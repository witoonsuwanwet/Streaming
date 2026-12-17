package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image"
	"image/jpeg"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"
)

var (
	user32                        = syscall.NewLazyDLL("user32.dll")
	gdi32                         = syscall.NewLazyDLL("gdi32.dll")
	kernel32                      = syscall.NewLazyDLL("kernel32.dll")
	procSetProcessDpiAwarenessCtx = user32.NewProc("SetProcessDpiAwarenessContext")
	procEnumWindows               = user32.NewProc("EnumWindows")
	procFindWindowExW             = user32.NewProc("FindWindowExW")
	procIsWindowVisible           = user32.NewProc("IsWindowVisible")
	procIsWindow                  = user32.NewProc("IsWindow")
	procIsIconic                  = user32.NewProc("IsIconic")
	procIsZoomed                  = user32.NewProc("IsZoomed")
	procPrintWindow               = user32.NewProc("PrintWindow")
	procGetWindowRect             = user32.NewProc("GetWindowRect")
	procGetWindowTextW            = user32.NewProc("GetWindowTextW")
	procGetClassNameW             = user32.NewProc("GetClassNameW")
	procGetWindowLongPtrW         = user32.NewProc("GetWindowLongPtrW")
	procMonitorFromPoint          = user32.NewProc("MonitorFromPoint")
	procGetMonitorInfoW           = user32.NewProc("GetMonitorInfoW")
	procShowWindow                = user32.NewProc("ShowWindow")
	procSetWindowPos              = user32.NewProc("SetWindowPos")
	procGetSystemMetrics          = user32.NewProc("GetSystemMetrics")
	procSetDisplayConfig          = user32.NewProc("SetDisplayConfig")
	procGetDC                     = user32.NewProc("GetDC")
	procReleaseDC                 = user32.NewProc("ReleaseDC")
	procCreateCompatibleDC        = gdi32.NewProc("CreateCompatibleDC")
	procCreateCompatibleBitmap    = gdi32.NewProc("CreateCompatibleBitmap")
	procDeleteDC                  = gdi32.NewProc("DeleteDC")
	procCreateDIBSection          = gdi32.NewProc("CreateDIBSection")
	procSelectObject              = gdi32.NewProc("SelectObject")
	procDeleteObject              = gdi32.NewProc("DeleteObject")
	procSetStretchBltMode         = gdi32.NewProc("SetStretchBltMode")
	procStretchBlt                = gdi32.NewProc("StretchBlt")
	procWaitNamedPipeW            = kernel32.NewProc("WaitNamedPipeW")
)

const (
	MONITOR_DEFAULTTOPRIMARY = 1
	GWL_EXSTYLE              = -20
	WS_EX_TOOLWINDOW         = 0x00000080
	SW_RESTORE               = 9
	SW_MAXIMIZE              = 3
	SWP_NOZORDER             = 0x0004
	SWP_NOACTIVATE           = 0x0010
	SM_CMONITORS             = 80
	SDC_TOPOLOGY_EXTEND      = 0x00000004
	SDC_APPLY                = 0x00000080
	PIPE_NAME                = `\\.\pipe\MTTVirtualDisplayPipe`
	VDD_XML_PATH             = `C:\VirtualDisplayDriver\vdd_settings.xml`
)

func getActiveMonitorCount() int {
	n, _, _ := procGetSystemMetrics.Call(SM_CMONITORS)
	return int(n)
}

func forceExtendTopology() {
	// Equivalent to Win+P -> Extend (activates brand-new virtual displays on fresh laptops!)
	procSetDisplayConfig.Call(0, 0, 0, 0, SDC_TOPOLOGY_EXTEND|SDC_APPLY)
}

type RECT struct {
	Left, Top, Right, Bottom int32
}

type MONITORINFO struct {
	CbSize    uint32
	RcMonitor RECT
	RcWork    RECT
	DwFlags   uint32
}

func getPrimaryMonitor() (RECT, RECT) {
	// On 64-bit Windows, POINT{0,0} packed into a single 64-bit register is 0
	hMon, _, _ := procMonitorFromPoint.Call(0, MONITOR_DEFAULTTOPRIMARY)
	var mi MONITORINFO
	mi.CbSize = uint32(unsafe.Sizeof(mi))
	procGetMonitorInfoW.Call(hMon, uintptr(unsafe.Pointer(&mi)))
	if mi.RcMonitor.Right-mi.RcMonitor.Left <= 0 {
		mi.RcMonitor = RECT{0, 0, 1920, 1080}
		mi.RcWork = RECT{0, 0, 1920, 1032}
	}
	return mi.RcMonitor, mi.RcWork
}

func getWindowText(hwnd uintptr) string {
	var buf [256]uint16
	n, _, _ := procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf[:n])
}

func getClassName(hwnd uintptr) string {
	var buf [128]uint16
	n, _, _ := procGetClassNameW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf[:n])
}

var skipClasses = map[string]bool{
	"Progman":                     true,
	"WorkerW":                     true,
	"Shell_TrayWnd":               true,
	"Shell_SecondaryTrayWnd":      true,
	"Windows.UI.Core.CoreWindow":  true,
	"ApplicationFrameWindow":      false, // allow UWP apps!
	"EdgeUiInputTopWndClass":      true,
	"DummyDWMListenerWindow":      true,
	"ForegroundStaging":           true,
}

type RescueResult struct {
	Rescued int      `json:"rescued"`
	Windows []string `json:"windows"`
}

func rescueWindowsToPrimary() RescueResult {
	priMon, priWork := getPrimaryMonitor()
	workW := priWork.Right - priWork.Left
	workH := priWork.Bottom - priWork.Top
	res := RescueResult{Windows: []string{}}
	stagger := int32(0)
	seen := make(map[uintptr]bool, 64)

	handleHwnd := func(hwnd uintptr) {
		if hwnd == 0 || seen[hwnd] {
			return
		}
		seen[hwnd] = true

		vis, _, _ := procIsWindowVisible.Call(hwnd)
		if vis == 0 {
			return
		}
		iconic, _, _ := procIsIconic.Call(hwnd)
		if iconic != 0 {
			return
		}

		cls := getClassName(hwnd)
		if skipClasses[cls] {
			return
		}
		title := strings.TrimSpace(getWindowText(hwnd))
		if title == "" {
			return
		}

		var r RECT
		ok, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&r)))
		if ok == 0 {
			return
		}
		w := r.Right - r.Left
		h := r.Bottom - r.Top
		if w < 50 || h < 50 {
			return
		}

		// Skip small tool windows / overlays (keep large fullscreen media players)
		idx := ^uintptr(19) // -20 = GWL_EXSTYLE
		exStyle, _, _ := procGetWindowLongPtrW.Call(hwnd, idx)
		if (exStyle&WS_EX_TOOLWINDOW) != 0 && (w < 640 || h < 360) {
			return
		}

		// Check if window center is OUTSIDE the primary monitor
		cx := (r.Left + r.Right) / 2
		cy := (r.Top + r.Bottom) / 2
		onPrimary := cx >= priMon.Left && cx < priMon.Right && cy >= priMon.Top && cy < priMon.Bottom
		if onPrimary {
			return
		}

		zoomed, _, _ := procIsZoomed.Call(hwnd)
		if zoomed != 0 {
			procShowWindow.Call(hwnd, SW_RESTORE)
			newW := workW - 120
			newH := workH - 120
			if newW < 400 {
				newW = workW
			}
			if newH < 300 {
				newH = workH
			}
			procSetWindowPos.Call(
				hwnd, 0,
				uintptr(priWork.Left+40), uintptr(priWork.Top+40),
				uintptr(newW), uintptr(newH),
				SWP_NOZORDER|SWP_NOACTIVATE,
			)
			procShowWindow.Call(hwnd, SW_MAXIMIZE)
		} else {
			newW := w
			newH := h
			if newW > workW-40 {
				newW = workW - 40
			}
			if newH > workH-40 {
				newH = workH - 40
			}
			newX := priWork.Left + 48 + (stagger%8)*28
			newY := priWork.Top + 48 + (stagger%8)*24
			if newX+newW > priWork.Right {
				newX = priWork.Left + 20
			}
			if newY+newH > priWork.Bottom {
				newY = priWork.Top + 20
			}
			stagger++
			procSetWindowPos.Call(
				hwnd, 0,
				uintptr(newX), uintptr(newY),
				uintptr(newW), uintptr(newH),
				SWP_NOZORDER|SWP_NOACTIVATE,
			)
		}

		res.Rescued++
		res.Windows = append(res.Windows, title)
	}

	cb := syscall.NewCallback(func(hwnd uintptr, lparam uintptr) uintptr {
		handleHwnd(hwnd)
		return 1
	})

	procEnumWindows.Call(cb, 0)

	// Also rescue band>1 fullscreen UWP apps (e.g. fullscreen Windows 11 Media Player) hidden from EnumWindows
	if clsAfw, err := syscall.UTF16PtrFromString("ApplicationFrameWindow"); err == nil {
		var cur uintptr
		for guard := 0; guard < 64; guard++ {
			cur, _, _ = procFindWindowExW.Call(0, cur, uintptr(unsafe.Pointer(clsAfw)), 0)
			if cur == 0 {
				break
			}
			handleHwnd(cur)
		}
	}
	return res
}

func pipeAvailable() bool {
	pName, _ := syscall.UTF16PtrFromString(PIPE_NAME)
	r, _, _ := procWaitNamedPipeW.Call(uintptr(unsafe.Pointer(pName)), 150)
	return r != 0
}

func sendPipeCommand(cmd string) error {
	pName, _ := syscall.UTF16PtrFromString(PIPE_NAME)
	h, err := syscall.CreateFile(
		pName,
		syscall.GENERIC_READ|syscall.GENERIC_WRITE,
		0,
		nil,
		syscall.OPEN_EXISTING,
		0,
		0,
	)
	if err != nil {
		// Retry write-only if pipe ACL restricts read
		h, err = syscall.CreateFile(
			pName,
			syscall.GENERIC_WRITE,
			0,
			nil,
			syscall.OPEN_EXISTING,
			0,
			0,
		)
		if err != nil {
			return fmt.Errorf("cannot open %s: %w", PIPE_NAME, err)
		}
	}
	defer syscall.CloseHandle(h)

	// Encode UTF-16LE with null terminator (matching MttVDD.dll wide-char command parser)
	u16 := utf16.Encode([]rune(cmd))
	u16 = append(u16, 0)
	raw := make([]byte, len(u16)*2)
	for i, v := range u16 {
		binary.LittleEndian.PutUint16(raw[i*2:i*2+2], v)
	}

	var written uint32
	if err := syscall.WriteFile(h, raw, &written, nil); err != nil {
		return fmt.Errorf("WriteFile pipe failed: %w", err)
	}
	return nil
}

func readXmlCount() (int, bool) {
	data, err := os.ReadFile(VDD_XML_PATH)
	if err != nil {
		return 0, false
	}
	re := regexp.MustCompile(`<count>\s*(\d+)\s*</count>`)
	m := re.FindSubmatch(data)
	if m == nil {
		return 0, true
	}
	n, _ := strconv.Atoi(string(m[1]))
	return n, true
}

type BITMAPINFOHEADER struct {
	BiSize          uint32
	BiWidth         int32
	BiHeight        int32
	BiPlanes        uint16
	BiBitCount      uint16
	BiCompression   uint32
	BiSizeImage     uint32
	BiXPelsPerMeter int32
	BiYPelsPerMeter int32
	BiClrUsed       uint32
	BiClrImportant  uint32
}

type BITMAPINFO struct {
	BmiHeader BITMAPINFOHEADER
	BmiColors [1]uint32
}

const (
	SRCCOPY         = 0x00CC0020
	HALFTONE        = 4
	DIB_RGB_COLORS  = 0
	BI_RGB          = 0
)

func captureRectToJpeg(x, y, sw, sh, dw, dh int, outPath string) error {
	hdcScreen, _, _ := procGetDC.Call(0)
	if hdcScreen == 0 {
		return fmt.Errorf("GetDC failed")
	}
	defer procReleaseDC.Call(0, hdcScreen)

	hdcMem, _, _ := procCreateCompatibleDC.Call(hdcScreen)
	if hdcMem == 0 {
		return fmt.Errorf("CreateCompatibleDC failed")
	}
	defer procDeleteDC.Call(hdcMem)

	var bmi BITMAPINFO
	bmi.BmiHeader.BiSize = uint32(unsafe.Sizeof(bmi.BmiHeader))
	bmi.BmiHeader.BiWidth = int32(dw)
	bmi.BmiHeader.BiHeight = -int32(dh) // top-down DIB
	bmi.BmiHeader.BiPlanes = 1
	bmi.BmiHeader.BiBitCount = 32
	bmi.BmiHeader.BiCompression = BI_RGB

	var bitsPtr uintptr
	hBmp, _, _ := procCreateDIBSection.Call(
		hdcMem,
		uintptr(unsafe.Pointer(&bmi)),
		DIB_RGB_COLORS,
		uintptr(unsafe.Pointer(&bitsPtr)),
		0, 0,
	)
	if hBmp == 0 || bitsPtr == 0 {
		return fmt.Errorf("CreateDIBSection failed")
	}
	defer procDeleteObject.Call(hBmp)

	oldObj, _, _ := procSelectObject.Call(hdcMem, hBmp)
	defer procSelectObject.Call(hdcMem, oldObj)

	procSetStretchBltMode.Call(hdcMem, HALFTONE)
	ok, _, _ := procStretchBlt.Call(
		hdcMem,
		0, 0, uintptr(dw), uintptr(dh),
		hdcScreen,
		uintptr(x), uintptr(y), uintptr(sw), uintptr(sh),
		SRCCOPY,
	)
	if ok == 0 {
		return fmt.Errorf("StretchBlt failed")
	}

	raw := unsafe.Slice((*byte)(unsafe.Pointer(bitsPtr)), dw*dh*4)
	img := image.NewRGBA(image.Rect(0, 0, dw, dh))
	// Convert BGRA -> RGBA
	for i := 0; i < len(raw); i += 4 {
		img.Pix[i] = raw[i+2]
		img.Pix[i+1] = raw[i+1]
		img.Pix[i+2] = raw[i]
		img.Pix[i+3] = 255
	}

	_ = os.MkdirAll(filepath.Dir(outPath), 0755)
	tmpPath := outPath + ".tmp"
	f, err := os.Create(tmpPath)
	if err != nil {
		return err
	}
	err = jpeg.Encode(f, img, &jpeg.Options{Quality: 68})
	_ = f.Close()
	if err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return os.Rename(tmpPath, outPath)
}

const PW_RENDERFULLCONTENT = 0x00000002

func captureWindowToJpeg(hwnd uintptr, dw, dh int, outPath string) error {
	if dw < 64 {
		dw = 320
	}
	if dh < 36 {
		dh = 180
	}
	valid, _, _ := procIsWindow.Call(hwnd)
	if valid == 0 {
		return fmt.Errorf("window not found")
	}
	iconic, _, _ := procIsIconic.Call(hwnd)
	if iconic != 0 {
		return fmt.Errorf("minimized")
	}

	var rc RECT
	ok, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rc)))
	if ok == 0 {
		return fmt.Errorf("GetWindowRect failed")
	}
	sw := int(rc.Right - rc.Left)
	sh := int(rc.Bottom - rc.Top)
	if sw < 32 || sh < 32 {
		return fmt.Errorf("window too small")
	}

	hdcScreen, _, _ := procGetDC.Call(0)
	if hdcScreen == 0 {
		return fmt.Errorf("GetDC failed")
	}
	defer procReleaseDC.Call(0, hdcScreen)

	hdcSrc, _, _ := procCreateCompatibleDC.Call(hdcScreen)
	if hdcSrc == 0 {
		return fmt.Errorf("CreateCompatibleDC src failed")
	}
	defer procDeleteDC.Call(hdcSrc)

	hBmpSrc, _, _ := procCreateCompatibleBitmap.Call(hdcScreen, uintptr(sw), uintptr(sh))
	if hBmpSrc == 0 {
		return fmt.Errorf("CreateCompatibleBitmap failed")
	}
	defer procDeleteObject.Call(hBmpSrc)
	oldSrc, _, _ := procSelectObject.Call(hdcSrc, hBmpSrc)
	defer procSelectObject.Call(hdcSrc, oldSrc)

	pwOk, _, _ := procPrintWindow.Call(hwnd, hdcSrc, PW_RENDERFULLCONTENT)
	if pwOk == 0 {
		pwOk, _, _ = procPrintWindow.Call(hwnd, hdcSrc, 0)
	}

	hdcDst, _, _ := procCreateCompatibleDC.Call(hdcScreen)
	if hdcDst == 0 {
		return fmt.Errorf("CreateCompatibleDC dst failed")
	}
	defer procDeleteDC.Call(hdcDst)

	var bmi BITMAPINFO
	bmi.BmiHeader.BiSize = uint32(unsafe.Sizeof(bmi.BmiHeader))
	bmi.BmiHeader.BiWidth = int32(dw)
	bmi.BmiHeader.BiHeight = -int32(dh) // top-down DIB
	bmi.BmiHeader.BiPlanes = 1
	bmi.BmiHeader.BiBitCount = 32
	bmi.BmiHeader.BiCompression = BI_RGB

	var bitsPtr uintptr
	hBmpDst, _, _ := procCreateDIBSection.Call(
		hdcDst,
		uintptr(unsafe.Pointer(&bmi)),
		DIB_RGB_COLORS,
		uintptr(unsafe.Pointer(&bitsPtr)),
		0, 0,
	)
	if hBmpDst == 0 || bitsPtr == 0 {
		return fmt.Errorf("CreateDIBSection dst failed")
	}
	defer procDeleteObject.Call(hBmpDst)
	oldDst, _, _ := procSelectObject.Call(hdcDst, hBmpDst)
	defer procSelectObject.Call(hdcDst, oldDst)

	raw := unsafe.Slice((*byte)(unsafe.Pointer(bitsPtr)), dw*dh*4)
	// Fill sleek dark background (#121216) for letterbox/pillarbox margins
	for i := 0; i < len(raw); i += 4 {
		raw[i] = 22   // B
		raw[i+1] = 18 // G
		raw[i+2] = 18 // R
		raw[i+3] = 255
	}

	// Preserve aspect ratio inside dw x dh
	scaleX := float64(dw) / float64(sw)
	scaleY := float64(dh) / float64(sh)
	scale := scaleX
	if scaleY < scale {
		scale = scaleY
	}
	fitW := int(float64(sw)*scale + 0.5)
	fitH := int(float64(sh)*scale + 0.5)
	if fitW < 1 {
		fitW = 1
	}
	if fitH < 1 {
		fitH = 1
	}
	offX := (dw - fitW) / 2
	offY := (dh - fitH) / 2

	procSetStretchBltMode.Call(hdcDst, HALFTONE)
	if pwOk != 0 {
		procStretchBlt.Call(
			hdcDst,
			uintptr(offX), uintptr(offY), uintptr(fitW), uintptr(fitH),
			hdcSrc,
			0, 0, uintptr(sw), uintptr(sh),
			SRCCOPY,
		)
	} else {
		procStretchBlt.Call(
			hdcDst,
			uintptr(offX), uintptr(offY), uintptr(fitW), uintptr(fitH),
			hdcScreen,
			uintptr(rc.Left), uintptr(rc.Top), uintptr(sw), uintptr(sh),
			SRCCOPY,
		)
	}

	// Detect completely black capture inside the drawn rect and fallback to screen composite region
	nonZero := 0
	sampleStep := 7
	for y := offY + 4; y < offY+fitH-4; y += sampleStep {
		for x := offX + 4; x < offX+fitW-4; x += sampleStep {
			idx := (y*dw + x) * 4
			if idx+2 < len(raw) && (raw[idx] > 4 || raw[idx+1] > 4 || raw[idx+2] > 4) {
				nonZero++
				if nonZero >= 6 {
					break
				}
			}
		}
		if nonZero >= 6 {
			break
		}
	}
	if nonZero < 6 && pwOk != 0 {
		procStretchBlt.Call(
			hdcDst,
			uintptr(offX), uintptr(offY), uintptr(fitW), uintptr(fitH),
			hdcScreen,
			uintptr(rc.Left), uintptr(rc.Top), uintptr(sw), uintptr(sh),
			SRCCOPY,
		)
	}

	img := image.NewRGBA(image.Rect(0, 0, dw, dh))
	for i := 0; i < len(raw); i += 4 {
		img.Pix[i] = raw[i+2]
		img.Pix[i+1] = raw[i+1]
		img.Pix[i+2] = raw[i]
		img.Pix[i+3] = 255
	}

	_ = os.MkdirAll(filepath.Dir(outPath), 0755)
	tmpPath := outPath + ".tmp"
	f, err := os.Create(tmpPath)
	if err != nil {
		return err
	}
	err = jpeg.Encode(f, img, &jpeg.Options{Quality: 74})
	_ = f.Close()
	if err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return os.Rename(tmpPath, outPath)
}

type VddDeviceInfo struct {
	Found      bool   `json:"deviceFound"`
	InstanceID string `json:"instanceId"`
	Status     string `json:"deviceStatus"`
	Problem    string `json:"problem"`
}

func findVddDevice() VddDeviceInfo {
	cmd := exec.Command("pnputil.exe", "/enum-devices", "/class", "Display")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.Output()
	if err != nil {
		return VddDeviceInfo{}
	}
	blocks := strings.Split(strings.ReplaceAll(string(out), "\r\n", "\n"), "\n\n")
	for _, blk := range blocks {
		low := strings.ToLower(blk)
		if !strings.Contains(low, "virtual display driver") &&
			!strings.Contains(low, "mikethetech") &&
			!strings.Contains(low, "mttvdd") {
			continue
		}
		info := VddDeviceInfo{Found: true}
		for _, line := range strings.Split(blk, "\n") {
			parts := strings.SplitN(line, ":", 2)
			if len(parts) != 2 {
				continue
			}
			k := strings.TrimSpace(parts[0])
			v := strings.TrimSpace(parts[1])
			switch k {
			case "Instance ID":
				info.InstanceID = v
			case "Status":
				info.Status = v
			case "Problem Code":
				info.Problem = v
			}
		}
		if info.InstanceID != "" {
			return info
		}
	}
	return VddDeviceInfo{}
}

func runPnpUtil(args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "pnputil.exe", args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func runPsPnpAction(verb string, instanceId string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	psCmd := fmt.Sprintf("%s-PnpDevice -InstanceId '%s' -Confirm:$false -ErrorAction Stop", verb, strings.ReplaceAll(instanceId, "'", "''"))
	cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command", psCmd)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

const defaultVddXmlTemplate = `<?xml version="1.0" encoding="UTF-8"?>
<vdd_settings>
    <monitors>
        <count>%d</count>
    </monitors>
    <gpu>
        <friendlyname>default</friendlyname>
    </gpu>
    <global>
        <g_refresh_rate>60</g_refresh_rate>
        <g_refresh_rate>120</g_refresh_rate>
    </global>
    <resolutions>
        <resolution>
            <width>1920</width>
            <height>1080</height>
            <refresh_rate>60</refresh_rate>
        </resolution>
        <resolution>
            <width>2560</width>
            <height>1440</height>
            <refresh_rate>60</refresh_rate>
        </resolution>
        <resolution>
            <width>3840</width>
            <height>2160</height>
            <refresh_rate>60</refresh_rate>
        </resolution>
    </resolutions>
    <logging>
        <SendLogsThroughPipe>true</SendLogsThroughPipe>
        <logging>false</logging>
        <debuglogging>false</debuglogging>
    </logging>
    <colour>
        <SDR10bit>false</SDR10bit>
        <HDRPlus>false</HDRPlus>
        <ColourFormat>RGB</ColourFormat>
    </colour>
    <cursor>
        <HardwareCursor>true</HardwareCursor>
        <CursorMaxX>128</CursorMaxX>
        <CursorMaxY>128</CursorMaxY>
        <AlphaCursorSupport>true</AlphaCursorSupport>
        <XorCursorSupportLevel>2</XorCursorSupportLevel>
    </cursor>
    <iddcx>
        <D3D12SwapChain>true</D3D12SwapChain>
        <VirtualI2c>false</VirtualI2c>
        <StaticDesktopReencodeFrameCount>0</StaticDesktopReencodeFrameCount>
    </iddcx>
</vdd_settings>
`

func writeXmlCount(count int) error {
	_ = os.MkdirAll(filepath.Dir(VDD_XML_PATH), 0755)
	data, err := os.ReadFile(VDD_XML_PATH)
	re := regexp.MustCompile(`<count>\s*\d+\s*</count>`)
	if err != nil || !re.Match(data) {
		// Fresh machine that has never created vdd_settings.xml before -> generate valid default XML!
		content := fmt.Sprintf(defaultVddXmlTemplate, count)
		return os.WriteFile(VDD_XML_PATH, []byte(content), 0644)
	}
	updated := re.ReplaceAll(data, []byte(fmt.Sprintf("<count>%d</count>", count)))
	return os.WriteFile(VDD_XML_PATH, updated, 0644)
}

func main() {
	dpiCtx := ^uintptr(3) // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
	procSetProcessDpiAwarenessCtx.Call(dpiCtx)

	if len(os.Args) < 2 {
		fmt.Println(`{"error":"usage: vdd-helper [status|rescue|set-count N|reload]"}`)
		os.Exit(1)
	}

	action := os.Args[1]
	switch action {
	case "status":
		cnt, xmlExists := readXmlCount()
		dev := findVddDevice()
		out := map[string]any{
			"pipeAvailable":   pipeAvailable(),
			"xmlExists":       xmlExists,
			"configuredCount": cnt,
			"deviceFound":     dev.Found,
			"instanceId":      dev.InstanceID,
			"deviceStatus":    dev.Status,
			"problem":         dev.Problem,
		}
		_ = json.NewEncoder(os.Stdout).Encode(out)

	case "rescue":
		res := rescueWindowsToPrimary()
		_ = json.NewEncoder(os.Stdout).Encode(res)

	case "set-count":
		if len(os.Args) < 3 {
			fmt.Println(`{"ok":false,"error":"missing count"}`)
			os.Exit(1)
		}
		n, err := strconv.Atoi(os.Args[2])
		if err != nil || n < 0 || n > 10 {
			fmt.Println(`{"ok":false,"error":"count must be 0..10"}`)
			os.Exit(1)
		}

		dev := findVddDevice()
		if !dev.Found {
			fmt.Println(`{"ok":false,"error":"Virtual Display Driver not installed"}`)
			os.Exit(1)
		}

		// Always rescue windows back to primary before reducing or disabling virtual displays
		curCnt, _ := readXmlCount()
		var rescued RescueResult
		if n == 0 || n < curCnt {
			rescued = rescueWindowsToPrimary()
		}

		// Cleanly disable device for 0 virtual displays (NEVER send count=0 to MttVDD — causes Code 43!)
		if n == 0 {
			pnpOut, pnpErr := runPnpUtil("/disable-device", dev.InstanceID)
			after := findVddDevice()
			ok := pnpErr == nil || strings.EqualFold(after.Status, "Disabled")
			out := map[string]any{
				"ok":           ok,
				"count":        0,
				"rescued":      rescued.Rescued,
				"windows":      rescued.Windows,
				"deviceStatus": after.Status,
			}
			if !ok {
				out["error"] = fmt.Sprintf("pnputil disable failed (run start.bat as Administrator): %s", pnpOut)
			}
			_ = json.NewEncoder(os.Stdout).Encode(out)
			if !ok {
				os.Exit(1)
			}
			return
		}

		// For N >= 1: update XML count, then cleanly disable -> enable device (also auto-heals Code 43!)
		xmlErr := writeXmlCount(n)
		if xmlErr != nil {
			fmt.Printf(`{"ok":false,"error":%q}`+"\n", "cannot write vdd_settings.xml (run as Administrator): "+xmlErr.Error())
			os.Exit(1)
		}

		if !strings.EqualFold(dev.Status, "Disabled") {
			_, _ = runPnpUtil("/disable-device", dev.InstanceID)
			time.Sleep(800 * time.Millisecond)
		}
		pnpOut, pnpErr := runPnpUtil("/enable-device", dev.InstanceID)
		mid := findVddDevice()
		if pnpErr != nil || !strings.EqualFold(mid.Status, "Started") {
			// Fallback to PowerShell Enable-PnpDevice if pnputil timed out or failed
			psOut, psErr := runPsPnpAction("Enable", dev.InstanceID)
			if psErr == nil {
				pnpErr = nil
				pnpOut = psOut
			} else if pnpOut == "" {
				pnpOut = psOut
			}
		}

		// Wait up to 6s for PnP virtual monitor enumeration, and apply Windows EXTEND topology if needed
		targetMons := 1 + n
		curMons := getActiveMonitorCount()
		for i := 0; i < 20; i++ {
			time.Sleep(300 * time.Millisecond)
			curMons = getActiveMonitorCount()
			if curMons >= targetMons {
				break
			}
			// On laptops defaulted to "PC screen only" or "Duplicate", apply Win+P -> Extend automatically!
			if i == 5 || i == 14 {
				forceExtendTopology()
			}
		}

		after := findVddDevice()
		ok := strings.EqualFold(after.Status, "Started")

		out := map[string]any{
			"ok":             ok,
			"count":          n,
			"activeMonitors": curMons,
			"rescued":        rescued.Rescued,
			"windows":        rescued.Windows,
			"deviceStatus":   after.Status,
			"problem":        after.Problem,
		}
		if !ok {
			out["error"] = fmt.Sprintf("VDD status=%s %s (%s)", after.Status, after.Problem, pnpOut)
		}
		_ = json.NewEncoder(os.Stdout).Encode(out)
		if !ok {
			os.Exit(1)
		}

	case "thumb":
		// Usage: vdd-helper thumb x y sw sh dw dh outPath
		if len(os.Args) < 9 {
			fmt.Println(`{"ok":false,"error":"usage: thumb x y sw sh dw dh outPath"}`)
			os.Exit(1)
		}
		x, _ := strconv.Atoi(os.Args[2])
		y, _ := strconv.Atoi(os.Args[3])
		sw, _ := strconv.Atoi(os.Args[4])
		sh, _ := strconv.Atoi(os.Args[5])
		dw, _ := strconv.Atoi(os.Args[6])
		dh, _ := strconv.Atoi(os.Args[7])
		outPath := os.Args[8]
		err := captureRectToJpeg(x, y, sw, sh, dw, dh, outPath)
		if err != nil {
			fmt.Printf(`{"ok":false,"error":%q}`+"\n", err.Error())
			os.Exit(1)
		}
		fmt.Println(`{"ok":true}`)

	case "win-thumb":
		// Usage: vdd-helper win-thumb hwndHexOrDec dw dh outPath
		if len(os.Args) < 6 {
			fmt.Println(`{"ok":false,"error":"usage: win-thumb hwnd dw dh outPath"}`)
			os.Exit(1)
		}
		hwndStr := strings.TrimSpace(os.Args[2])
		var hwndVal uint64
		var parseErr error
		if strings.HasPrefix(strings.ToLower(hwndStr), "0x") {
			hwndVal, parseErr = strconv.ParseUint(hwndStr[2:], 16, 64)
		} else {
			hwndVal, parseErr = strconv.ParseUint(hwndStr, 10, 64)
		}
		if parseErr != nil || hwndVal == 0 {
			fmt.Println(`{"ok":false,"error":"invalid hwnd"}`)
			os.Exit(1)
		}
		dw, _ := strconv.Atoi(os.Args[3])
		dh, _ := strconv.Atoi(os.Args[4])
		outPath := os.Args[5]
		err := captureWindowToJpeg(uintptr(hwndVal), dw, dh, outPath)
		if err != nil {
			fmt.Printf(`{"ok":false,"error":%q}`+"\n", err.Error())
			os.Exit(1)
		}
		fmt.Println(`{"ok":true}`)

	case "reload":
		err := sendPipeCommand("RELOAD_DRIVER")
		out := map[string]any{"ok": err == nil}
		if err != nil {
			out["error"] = err.Error()
		}
		_ = json.NewEncoder(os.Stdout).Encode(out)
		if err != nil {
			os.Exit(1)
		}

	default:
		fmt.Printf(`{"ok":false,"error":"unknown action %s"}`+"\n", action)
		os.Exit(1)
	}
}
