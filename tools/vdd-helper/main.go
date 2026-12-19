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
	setupapi                      = syscall.NewLazyDLL("setupapi.dll")
	cfgmgr32                      = syscall.NewLazyDLL("cfgmgr32.dll")
	dwmapi                        = syscall.NewLazyDLL("dwmapi.dll")
	wlanapi                       = syscall.NewLazyDLL("wlanapi.dll")
	procWlanOpenHandle            = wlanapi.NewProc("WlanOpenHandle")
	procWlanCloseHandle           = wlanapi.NewProc("WlanCloseHandle")
	procWlanEnumInterfaces        = wlanapi.NewProc("WlanEnumInterfaces")
	procWlanFreeMemory            = wlanapi.NewProc("WlanFreeMemory")
	procWlanSetInterface          = wlanapi.NewProc("WlanSetInterface")
	procDwmGetWindowAttribute     = dwmapi.NewProc("DwmGetWindowAttribute")
	procSetProcessDpiAwarenessCtx = user32.NewProc("SetProcessDpiAwarenessContext")
	procEnumWindows               = user32.NewProc("EnumWindows")
	procEnumChildWindows          = user32.NewProc("EnumChildWindows")
	procEnumDisplayMonitors       = user32.NewProc("EnumDisplayMonitors")
	procFindWindowExW             = user32.NewProc("FindWindowExW")
	procIsWindowVisible           = user32.NewProc("IsWindowVisible")
	procIsWindow                  = user32.NewProc("IsWindow")
	procIsIconic                  = user32.NewProc("IsIconic")
	procIsZoomed                  = user32.NewProc("IsZoomed")
	procPrintWindow               = user32.NewProc("PrintWindow")
	procGetWindowRect             = user32.NewProc("GetWindowRect")
	procGetWindowPlacement        = user32.NewProc("GetWindowPlacement")
	procGetWindow                 = user32.NewProc("GetWindow")
	procGetWindowBand             = user32.NewProc("GetWindowBand")
	procGetWindowThreadProcessId  = user32.NewProc("GetWindowThreadProcessId")
	procGetWindowTextW            = user32.NewProc("GetWindowTextW")
	procGetClassNameW             = user32.NewProc("GetClassNameW")
	procGetWindowLongPtrW         = user32.NewProc("GetWindowLongPtrW")
	procMonitorFromPoint          = user32.NewProc("MonitorFromPoint")
	procMonitorFromWindow         = user32.NewProc("MonitorFromWindow")
	procGetMonitorInfoW           = user32.NewProc("GetMonitorInfoW")
	procCreateToolhelp32Snapshot  = kernel32.NewProc("CreateToolhelp32Snapshot")
	procProcess32FirstW           = kernel32.NewProc("Process32FirstW")
	procProcess32NextW            = kernel32.NewProc("Process32NextW")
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
	procCreateJobObjectW          = kernel32.NewProc("CreateJobObjectW")
	procSetInformationJobObject   = kernel32.NewProc("SetInformationJobObject")
	procAssignProcessToJobObject  = kernel32.NewProc("AssignProcessToJobObject")
	procGetCurrentProcess         = kernel32.NewProc("GetCurrentProcess")

	procSetupDiGetClassDevsW            = setupapi.NewProc("SetupDiGetClassDevsW")
	procSetupDiCreateDeviceInfoList     = setupapi.NewProc("SetupDiCreateDeviceInfoList")
	procSetupDiOpenDeviceInfoW          = setupapi.NewProc("SetupDiOpenDeviceInfoW")
	procSetupDiEnumDeviceInfo           = setupapi.NewProc("SetupDiEnumDeviceInfo")
	procSetupDiGetDeviceInstanceIdW     = setupapi.NewProc("SetupDiGetDeviceInstanceIdW")
	procSetupDiGetDeviceRegistryPropW   = setupapi.NewProc("SetupDiGetDeviceRegistryPropertyW")
	procSetupDiSetClassInstallParamsW   = setupapi.NewProc("SetupDiSetClassInstallParamsW")
	procSetupDiCallClassInstaller       = setupapi.NewProc("SetupDiCallClassInstaller")
	procSetupDiDestroyDeviceInfoList    = setupapi.NewProc("SetupDiDestroyDeviceInfoList")
	procCMGetDevNodeStatus              = cfgmgr32.NewProc("CM_Get_DevNode_Status")

	// Kept open for process lifetime so JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE terminates all child processes on exit/kill
	processJobHandle uintptr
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

	JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE  = 0x00002000
	JobObjectExtendedLimitInformation   = 9
	INVALID_HANDLE_VALUE                = ^uintptr(0)
	DIGCF_PRESENT                       = 0x00000002
	SPDRP_DEVICEDESC                    = 0x00000000
	SPDRP_HARDWAREID                    = 0x00000001
	SPDRP_MFG                           = 0x0000000B
	SPDRP_FRIENDLYNAME                  = 0x0000000C
	DIF_PROPERTYCHANGE                  = 0x00000012
	DICS_ENABLE                         = 0x00000001
	DICS_DISABLE                        = 0x00000002
	DICS_FLAG_GLOBAL                    = 0x00000001
	CR_SUCCESS                          = 0x00000000
	DN_STARTED                          = 0x00000008
	DN_HAS_PROBLEM                      = 0x00000400
	CM_PROB_DISABLED                    = 22
	DWMWA_CLOAKED                       = 14
)

type jobObjectBasicLimitInfo struct {
	PerProcessUserTimeLimit int64
	PerJobUserTimeLimit     int64
	LimitFlags              uint32
	MinimumWorkingSetSize   uintptr
	MaximumWorkingSetSize   uintptr
	ActiveProcessLimit      uint32
	Affinity                uintptr
	PriorityClass           uint32
	SchedulingClass         uint32
}

type ioCounters struct {
	ReadOperationCount  uint64
	WriteOperationCount uint64
	OtherOperationCount uint64
	ReadTransferCount   uint64
	WriteTransferCount  uint64
	OtherTransferCount  uint64
}

type jobObjectExtendedLimitInfo struct {
	BasicLimitInformation jobObjectBasicLimitInfo
	IoInfo                ioCounters
	ProcessMemoryLimit    uintptr
	JobMemoryLimit        uintptr
	PeakProcessMemoryUsed uintptr
	PeakJobMemoryUsed     uintptr
}

type winGUID struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]byte
}

var guidDevClassDisplay = winGUID{
	Data1: 0x4d36e968,
	Data2: 0xe325,
	Data3: 0x11ce,
	Data4: [8]byte{0xbf, 0xc1, 0x08, 0x00, 0x2b, 0xe1, 0x03, 0x18},
}

type spDevInfoData struct {
	CbSize    uint32
	ClassGuid winGUID
	DevInst   uint32
	Reserved  uintptr
}

type spClassInstallHeader struct {
	CbSize          uint32
	InstallFunction uint32
}

type spPropChangeParams struct {
	ClassInstallHeader spClassInstallHeader
	StateChange        uint32
	Scope              uint32
	HwProfile          uint32
}

// setupProcessJobObject binds this helper process to a Windows Job Object with
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE so that if vdd-helper is killed or times out,
// Windows immediately terminates any child processes (pnputil / powershell) too.
func setupProcessJobObject() bool {
	hJob, _, _ := procCreateJobObjectW.Call(0, 0)
	if hJob == 0 {
		return false
	}
	var info jobObjectExtendedLimitInfo
	info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	ok, _, _ := procSetInformationJobObject.Call(
		hJob,
		JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		unsafe.Sizeof(info),
	)
	if ok == 0 {
		_ = syscall.CloseHandle(syscall.Handle(hJob))
		return false
	}
	curProc, _, _ := procGetCurrentProcess.Call()
	assigned, _, _ := procAssignProcessToJobObject.Call(hJob, curProc)
	if assigned == 0 {
		_ = syscall.CloseHandle(syscall.Handle(hJob))
		return false
	}
	processJobHandle = hJob
	return true
}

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
		var cloaked uint32
		cls := getClassName(hwnd)
		if hr, _, _ := procDwmGetWindowAttribute.Call(hwnd, DWMWA_CLOAKED, uintptr(unsafe.Pointer(&cloaked)), unsafe.Sizeof(cloaked)); hr == 0 && cloaked != 0 {
			// Allow rescuing Windows 11 band=8 fullscreen UWP apps (ApplicationFrameWindow, R3-39)
			var band uint32
			if procGetWindowBand.Find() == nil {
				procGetWindowBand.Call(hwnd, uintptr(unsafe.Pointer(&band)))
			}
			if !(band == 8 && cls == "ApplicationFrameWindow") {
				return
			}
		}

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
	if sw <= 0 || sh <= 0 || dw < 16 || dh < 16 || dw > 8192 || dh > 8192 {
		return fmt.Errorf("invalid capture dimensions: %dx%d -> %dx%d", sw, sh, dw, dh)
	}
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
	tmpPath := fmt.Sprintf("%s.%d.tmp", outPath, os.Getpid())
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
	tmpPath := fmt.Sprintf("%s.%d.tmp", outPath, os.Getpid())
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
	Found       bool   `json:"deviceFound"`
	InstanceID  string `json:"instanceId"`
	Status      string `json:"deviceStatus"`
	Problem     string `json:"problem"`
	QueryMethod string `json:"queryMethod,omitempty"`
}

func getDevRegistryPropString(hDevInfo uintptr, devInfo *spDevInfoData, prop uint32) string {
	var regType uint32
	var reqSize uint32
	procSetupDiGetDeviceRegistryPropW.Call(
		hDevInfo,
		uintptr(unsafe.Pointer(devInfo)),
		uintptr(prop),
		uintptr(unsafe.Pointer(&regType)),
		0,
		0,
		uintptr(unsafe.Pointer(&reqSize)),
	)
	if reqSize == 0 || reqSize > 32768 {
		return ""
	}
	buf := make([]uint16, (reqSize+1)/2)
	ok, _, _ := procSetupDiGetDeviceRegistryPropW.Call(
		hDevInfo,
		uintptr(unsafe.Pointer(devInfo)),
		uintptr(prop),
		uintptr(unsafe.Pointer(&regType)),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)*2),
		0,
	)
	if ok == 0 {
		return ""
	}
	// Handles both REG_SZ and REG_MULTI_SZ (replace embedded NULs with spaces for substring search)
	var b strings.Builder
	start := 0
	for i, v := range buf {
		if v == 0 {
			if i > start {
				if b.Len() > 0 {
					b.WriteByte(' ')
				}
				b.WriteString(syscall.UTF16ToString(buf[start:i]))
			}
			start = i + 1
		}
	}
	if start < len(buf) {
		if b.Len() > 0 {
			b.WriteByte(' ')
		}
		b.WriteString(syscall.UTF16ToString(buf[start:]))
	}
	return b.String()
}

func getDevInstanceID(hDevInfo uintptr, devInfo *spDevInfoData) string {
	var buf [512]uint16
	var reqSize uint32
	ok, _, _ := procSetupDiGetDeviceInstanceIdW.Call(
		hDevInfo,
		uintptr(unsafe.Pointer(devInfo)),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)),
		uintptr(unsafe.Pointer(&reqSize)),
	)
	if ok == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf[:])
}

func isMttVddText(s string) bool {
	low := strings.ToLower(s)
	return strings.Contains(low, "virtual display driver") ||
		strings.Contains(low, "mikethetech") ||
		strings.Contains(low, "mttvdd")
}

func queryDevNodeStatus(devInst uint32) (status string, problem string) {
	var devStatus uint32
	var probNum uint32
	cr, _, _ := procCMGetDevNodeStatus.Call(
		uintptr(unsafe.Pointer(&devStatus)),
		uintptr(unsafe.Pointer(&probNum)),
		uintptr(devInst),
		0,
	)
	if cr != CR_SUCCESS {
		return "Disconnected", ""
	}
	if (devStatus & DN_HAS_PROBLEM) != 0 {
		if probNum == CM_PROB_DISABLED {
			return "Disabled", ""
		}
		return "Problem", fmt.Sprintf("%d (0x%X)", probNum, probNum)
	}
	if (devStatus & DN_STARTED) != 0 {
		return "Started", ""
	}
	return "Stopped", ""
}

func findVddDeviceSetupAPI() (VddDeviceInfo, bool) {
	if err := setupapi.Load(); err != nil {
		return VddDeviceInfo{}, false
	}
	if err := cfgmgr32.Load(); err != nil {
		return VddDeviceInfo{}, false
	}

	// First scan present Display devices (includes Enabled, Disabled, and Problem devices; skips stale ghosts)
	for _, flags := range []uintptr{DIGCF_PRESENT, 0} {
		hDevInfo, _, _ := procSetupDiGetClassDevsW.Call(
			uintptr(unsafe.Pointer(&guidDevClassDisplay)),
			0,
			0,
			flags,
		)
		if hDevInfo == 0 || hDevInfo == INVALID_HANDLE_VALUE {
			return VddDeviceInfo{}, false
		}

		var fallbackMatch VddDeviceInfo
		for idx := uint32(0); idx < 512; idx++ {
			var devInfo spDevInfoData
			devInfo.CbSize = uint32(unsafe.Sizeof(devInfo))
			ok, _, _ := procSetupDiEnumDeviceInfo.Call(
				hDevInfo,
				uintptr(idx),
				uintptr(unsafe.Pointer(&devInfo)),
			)
			if ok == 0 {
				break
			}

			instID := getDevInstanceID(hDevInfo, &devInfo)
			desc := getDevRegistryPropString(hDevInfo, &devInfo, SPDRP_DEVICEDESC)
			friendly := getDevRegistryPropString(hDevInfo, &devInfo, SPDRP_FRIENDLYNAME)
			mfg := getDevRegistryPropString(hDevInfo, &devInfo, SPDRP_MFG)
			hwIDs := getDevRegistryPropString(hDevInfo, &devInfo, SPDRP_HARDWAREID)

			combined := instID + " " + desc + " " + friendly + " " + mfg + " " + hwIDs
			if !isMttVddText(combined) || instID == "" {
				continue
			}

			st, prob := queryDevNodeStatus(devInfo.DevInst)
			info := VddDeviceInfo{
				Found:       true,
				InstanceID:  instID,
				Status:      st,
				Problem:     prob,
				QueryMethod: "setupapi",
			}
			if st != "Disconnected" {
				procSetupDiDestroyDeviceInfoList.Call(hDevInfo)
				return info, true
			}
			if !fallbackMatch.Found {
				fallbackMatch = info
			}
		}
		procSetupDiDestroyDeviceInfoList.Call(hDevInfo)
		if fallbackMatch.Found {
			return fallbackMatch, true
		}
	}

	return VddDeviceInfo{QueryMethod: "setupapi"}, true
}

func findVddDevicePnpUtil() VddDeviceInfo {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "pnputil.exe", "/enum-devices", "/class", "Display")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.Output()
	if err != nil {
		return VddDeviceInfo{QueryMethod: "pnputil"}
	}
	blocks := strings.Split(strings.ReplaceAll(string(out), "\r\n", "\n"), "\n\n")
	for _, blk := range blocks {
		if !isMttVddText(blk) {
			continue
		}
		info := VddDeviceInfo{Found: true, QueryMethod: "pnputil"}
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
	return VddDeviceInfo{QueryMethod: "pnputil"}
}

func findVddDevice() VddDeviceInfo {
	if info, ok := findVddDeviceSetupAPI(); ok {
		return info
	}
	return findVddDevicePnpUtil()
}

func setDeviceEnabledSetupAPI(instanceID string, enable bool) error {
	if err := setupapi.Load(); err != nil {
		return err
	}
	pInst, err := syscall.UTF16PtrFromString(instanceID)
	if err != nil {
		return err
	}

	done := make(chan error, 1)
	go func() {
		hDevInfo, _, callErr := procSetupDiCreateDeviceInfoList.Call(0, 0)
		if hDevInfo == 0 || hDevInfo == INVALID_HANDLE_VALUE {
			done <- fmt.Errorf("SetupDiCreateDeviceInfoList failed: %v", callErr)
			return
		}
		defer procSetupDiDestroyDeviceInfoList.Call(hDevInfo)

		var devInfo spDevInfoData
		devInfo.CbSize = uint32(unsafe.Sizeof(devInfo))
		ok, _, callErr := procSetupDiOpenDeviceInfoW.Call(
			hDevInfo,
			uintptr(unsafe.Pointer(pInst)),
			0,
			0,
			uintptr(unsafe.Pointer(&devInfo)),
		)
		if ok == 0 {
			done <- fmt.Errorf("SetupDiOpenDeviceInfoW failed: %v", callErr)
			return
		}

		stateChange := uint32(DICS_DISABLE)
		if enable {
			stateChange = DICS_ENABLE
		}
		var params spPropChangeParams
		params.ClassInstallHeader.CbSize = uint32(unsafe.Sizeof(params.ClassInstallHeader))
		params.ClassInstallHeader.InstallFunction = DIF_PROPERTYCHANGE
		params.StateChange = stateChange
		params.Scope = DICS_FLAG_GLOBAL
		params.HwProfile = 0

		ok, _, callErr = procSetupDiSetClassInstallParamsW.Call(
			hDevInfo,
			uintptr(unsafe.Pointer(&devInfo)),
			uintptr(unsafe.Pointer(&params)),
			unsafe.Sizeof(params),
		)
		if ok == 0 {
			done <- fmt.Errorf("SetupDiSetClassInstallParamsW failed: %v", callErr)
			return
		}

		ok, _, callErr = procSetupDiCallClassInstaller.Call(
			DIF_PROPERTYCHANGE,
			hDevInfo,
			uintptr(unsafe.Pointer(&devInfo)),
		)
		if ok == 0 {
			done <- fmt.Errorf("SetupDiCallClassInstaller failed: %v", callErr)
			return
		}
		done <- nil
	}()

	select {
	case err := <-done:
		return err
	case <-time.After(15 * time.Second):
		return fmt.Errorf("SetupDiCallClassInstaller timed out after 15s")
	}
}

func runPnpUtil(args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "pnputil.exe", args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func runPsPnpAction(verb string, instanceId string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	psCmd := fmt.Sprintf("%s-PnpDevice -InstanceId '%s' -Confirm:$false -ErrorAction Stop", verb, strings.ReplaceAll(instanceId, "'", "''"))
	cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command", psCmd)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

// setVddDeviceEnabled prefers direct Win32 SetupAPI (zero child processes, <200ms)
// and falls back to pnputil.exe (inside the process Job Object) only if SetupAPI fails.
func setVddDeviceEnabled(instanceID string, enable bool) (method string, detail string, err error) {
	if apiErr := setDeviceEnabledSetupAPI(instanceID, enable); apiErr == nil {
		return "setupapi", "", nil
	} else {
		// Re-check current status first in case SetupAPI transitioned the device just as timeout fired
		cur := findVddDevice()
		if enable && strings.EqualFold(cur.Status, "Started") {
			return "setupapi", "", nil
		}
		if !enable && strings.EqualFold(cur.Status, "Disabled") {
			return "setupapi", "", nil
		}
		flag := "/disable-device"
		if enable {
			flag = "/enable-device"
		}
		pnpOut, pnpErr := runPnpUtil(flag, instanceID)
		if pnpErr == nil {
			return "pnputil", pnpOut, nil
		}
		if pnpOut == "" {
			pnpOut = apiErr.Error()
		}
		return "pnputil", pnpOut, pnpErr
	}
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
        <D3D12SwapChain>false</D3D12SwapChain>
        <fp16_surface_support>false</fp16_surface_support>
        <VirtualI2c>false</VirtualI2c>
        <StaticDesktopReencodeFrameCount>0</StaticDesktopReencodeFrameCount>
    </iddcx>
</vdd_settings>
`

// optimizeVddXmlBytes disables high-RAM MttVDD options (D3D12SwapChain, fp16_surface_support, HDRPlus, SDR10bit)
// to save ~0.5-1.5GB of DWM/iGPU shared memory when running 3 virtual displays on 16GB hosts (R3-08).
func optimizeVddXmlBytes(data []byte) ([]byte, bool) {
	orig := string(data)
	out := orig
	tags := []string{"D3D12SwapChain", "fp16_surface_support", "HDRPlus", "SDR10bit"}
	for _, tag := range tags {
		re := regexp.MustCompile(`(?i)(<` + tag + `>)\s*true\s*(</` + tag + `>)`)
		out = re.ReplaceAllString(out, "${1}false${2}")
	}
	return []byte(out), out != orig
}

func optimizeVddXmlFile(xmlPath string) (bool, error) {
	data, err := os.ReadFile(xmlPath)
	if err != nil {
		return false, err
	}
	next, changed := optimizeVddXmlBytes(data)
	if !changed {
		return false, nil
	}
	tmpPath := fmt.Sprintf("%s.%d.tmp", xmlPath, os.Getpid())
	if err := os.WriteFile(tmpPath, next, 0644); err != nil {
		return false, err
	}
	if err := os.Rename(tmpPath, xmlPath); err != nil {
		_ = os.Remove(tmpPath)
		return false, err
	}
	return true, nil
}

// setWlanBackgroundScan calls Windows Native Wifi WlanSetInterface (OpCode 6 = background_scan_enabled)
// so Mode [1] (LAN/Wi-Fi/Mobile Hotspot) avoids 100-500ms stalls every 60 seconds (R3-11).
func setWlanBackgroundScan(enabled bool) (updated int, total int, err error) {
	if loadErr := wlanapi.Load(); loadErr != nil {
		return 0, 0, loadErr
	}
	var negVer uint32
	var hClient uintptr
	r, _, _ := procWlanOpenHandle.Call(2, 0, uintptr(unsafe.Pointer(&negVer)), uintptr(unsafe.Pointer(&hClient)))
	if r != 0 || hClient == 0 {
		return 0, 0, fmt.Errorf("WlanOpenHandle returned %d", r)
	}
	defer procWlanCloseHandle.Call(hClient, 0)

	var pList uintptr
	r, _, _ = procWlanEnumInterfaces.Call(hClient, 0, uintptr(unsafe.Pointer(&pList)))
	if r != 0 || pList == 0 {
		return 0, 0, fmt.Errorf("WlanEnumInterfaces returned %d", r)
	}
	defer procWlanFreeMemory.Call(pList)

	count := int(*(*uint32)(unsafe.Pointer(pList)))
	if count < 0 || count > 64 {
		return 0, 0, nil
	}
	var val int32
	if enabled {
		val = 1
	}
	const opcodeBgScan = 6
	const itemSize = 532 // sizeof(WLAN_INTERFACE_INFO): 16-byte GUID + 512-byte WCHAR[256] + 4-byte state
	for i := 0; i < count; i++ {
		guidPtr := pList + 8 + uintptr(i)*itemSize
		rSet, _, _ := procWlanSetInterface.Call(
			hClient,
			guidPtr,
			opcodeBgScan,
			4,
			uintptr(unsafe.Pointer(&val)),
			0,
		)
		if rSet == 0 {
			updated++
		}
	}
	return updated, count, nil
}

func writeXmlCount(count int) error {
	_ = os.MkdirAll(filepath.Dir(VDD_XML_PATH), 0755)
	data, err := os.ReadFile(VDD_XML_PATH)
	reScoped := regexp.MustCompile(`(?s)(<monitors\b[^>]*>.*?<count>)\s*\d+\s*(</count>)`)
	var outBytes []byte
	if err != nil || !reScoped.Match(data) {
		// Fresh machine that has never created vdd_settings.xml before -> generate valid default XML!
		outBytes = []byte(fmt.Sprintf(defaultVddXmlTemplate, count))
	} else {
		outBytes = reScoped.ReplaceAll(data, []byte(fmt.Sprintf("${1}%d${2}", count)))
		outBytes, _ = optimizeVddXmlBytes(outBytes)
	}
	tmpPath := fmt.Sprintf("%s.%d.tmp", VDD_XML_PATH, os.Getpid())
	if err := os.WriteFile(tmpPath, outBytes, 0644); err != nil {
		return err
	}
	return os.Rename(tmpPath, VDD_XML_PATH)
}

type POINT struct {
	X, Y int32
}

type MONITORINFOEXW struct {
	CbSize    uint32
	RcMonitor RECT
	RcWork    RECT
	DwFlags   uint32
	SzDevice  [32]uint16
}

type WINDOWPLACEMENT struct {
	Length           uint32
	Flags            uint32
	ShowCmd          uint32
	PtMinPosition    POINT
	PtMaxPosition    POINT
	RcNormalPosition RECT
}

type PROCESSENTRY32W struct {
	Size            uint32
	CntUsage        uint32
	ProcessID       uint32
	DefaultHeapID   uintptr
	ModuleID        uint32
	CntThreads      uint32
	ParentProcessID uint32
	PriClassBase    int32
	Flags           uint32
	ExeFile         [260]uint16
}

type DisplayItem struct {
	Index      int    `json:"index"`
	DeviceName string `json:"deviceName"`
	Primary    bool   `json:"primary"`
	X          int32  `json:"x"`
	Y          int32  `json:"y"`
	Width      int32  `json:"width"`
	Height     int32  `json:"height"`
}

type WindowItem struct {
	Hwnd        string `json:"hwnd"`
	HwndDec     int64  `json:"hwndDec"`
	Title       string `json:"title"`
	ClassName   string `json:"className"`
	Pid         uint32 `json:"pid"`
	ProcessName string `json:"processName"`
	X           int32  `json:"x"`
	Y           int32  `json:"y"`
	Width       int32  `json:"width"`
	Height      int32  `json:"height"`
	Minimized   bool   `json:"minimized"`
	Fullscreen  bool   `json:"fullscreen"`
	Band        uint32 `json:"band"`
}

// listDisplaysNative enumerates active Windows displays with true physical pixel bounds (<15ms, replaces PowerShell Add-Type, R3-14)
func listDisplaysNative() []DisplayItem {
	items := make([]DisplayItem, 0, 8)
	cb := syscall.NewCallback(func(hMon, hdc, lprc, dwData uintptr) uintptr {
		var mi MONITORINFOEXW
		mi.CbSize = uint32(unsafe.Sizeof(mi))
		ok, _, _ := procGetMonitorInfoW.Call(hMon, uintptr(unsafe.Pointer(&mi)))
		if ok != 0 {
			w := mi.RcMonitor.Right - mi.RcMonitor.Left
			h := mi.RcMonitor.Bottom - mi.RcMonitor.Top
			if w > 0 && h > 0 {
				items = append(items, DisplayItem{
					Index:      len(items),
					DeviceName: syscall.UTF16ToString(mi.SzDevice[:]),
					Primary:    (mi.DwFlags & 1) != 0,
					X:          mi.RcMonitor.Left,
					Y:          mi.RcMonitor.Top,
					Width:      w,
					Height:     h,
				})
			}
		}
		return 1
	})
	procEnumDisplayMonitors.Call(0, 0, cb, 0)
	return items
}

func snapshotProcessNames() map[uint32]string {
	out := make(map[uint32]string, 256)
	const th32csSnapProcess = 0x00000002
	snap, _, _ := procCreateToolhelp32Snapshot.Call(th32csSnapProcess, 0)
	if snap == 0 || snap == INVALID_HANDLE_VALUE {
		return out
	}
	defer syscall.CloseHandle(syscall.Handle(snap))

	var pe PROCESSENTRY32W
	pe.Size = uint32(unsafe.Sizeof(pe))
	ok, _, _ := procProcess32FirstW.Call(snap, uintptr(unsafe.Pointer(&pe)))
	for ok != 0 {
		name := syscall.UTF16ToString(pe.ExeFile[:])
		if strings.HasSuffix(strings.ToLower(name), ".exe") {
			name = name[:len(name)-4]
		}
		out[pe.ProcessID] = name
		ok, _, _ = procProcess32NextW.Call(snap, uintptr(unsafe.Pointer(&pe)))
	}
	return out
}

// listWindowsNative enumerates top-level desktop & UWP band=8 windows with physical bounds (<25ms, replaces PowerShell csc.exe, R3-14)
func listWindowsNative() []WindowItem {
	const (
		dwmwaExtendedFrameBounds = 9
		monitorDefaultToNull     = 0
		gwOwner                  = 4
		wsExAppWindow            = 0x00040000
		wsExNoActivate           = 0x08000000
		wsExTransparent          = 0x00000020
	)
	procNames := snapshotProcessNames()
	clsAppFrame, _ := syscall.UTF16PtrFromString("ApplicationFrameWindow")
	clsCoreWin, _ := syscall.UTF16PtrFromString("Windows.UI.Core.CoreWindow")

	getBand := func(hwnd uintptr) uint32 {
		var band uint32
		if procGetWindowBand.Find() == nil {
			procGetWindowBand.Call(hwnd, uintptr(unsafe.Pointer(&band)))
		}
		return band
	}

	type detachedCore struct {
		pid   uint32
		band  uint32
		title string
	}
	detachedCores := make([]detachedCore, 0, 16)
	var cCur uintptr
	for g := 0; g < 64; g++ {
		cCur, _, _ = procFindWindowExW.Call(0, cCur, uintptr(unsafe.Pointer(clsCoreWin)), 0)
		if cCur == 0 {
			break
		}
		var cpid uint32
		procGetWindowThreadProcessId.Call(cCur, uintptr(unsafe.Pointer(&cpid)))
		if cpid == 0 {
			continue
		}
		detachedCores = append(detachedCores, detachedCore{
			pid:   cpid,
			band:  getBand(cCur),
			title: strings.TrimSpace(getWindowText(cCur)),
		})
	}

	findUwpChildPid := func(frameHwnd uintptr, hostPid uint32) uint32 {
		var child uintptr
		for g := 0; g < 32; g++ {
			child, _, _ = procFindWindowExW.Call(frameHwnd, child, uintptr(unsafe.Pointer(clsCoreWin)), 0)
			if child == 0 {
				break
			}
			var cpid uint32
			procGetWindowThreadProcessId.Call(child, uintptr(unsafe.Pointer(&cpid)))
			if cpid != 0 && cpid != hostPid {
				return cpid
			}
		}
		var found uint32
		childCb := syscall.NewCallback(func(ch, lp uintptr) uintptr {
			var cpid uint32
			procGetWindowThreadProcessId.Call(ch, uintptr(unsafe.Pointer(&cpid)))
			if cpid != 0 && cpid != hostPid {
				found = cpid
				return 0
			}
			return 1
		})
		procEnumChildWindows.Call(frameHwnd, childCb, 0)
		return found
	}

	findDetachedCorePid := func(hostPid uint32, band uint32, title string) uint32 {
		tLow := strings.ToLower(title)
		var fallback uint32
		for _, dc := range detachedCores {
			if dc.pid == 0 || dc.pid == hostPid {
				continue
			}
			if dc.title != "" && tLow != "" && (strings.Contains(strings.ToLower(dc.title), tLow) || strings.Contains(tLow, strings.ToLower(dc.title))) {
				return dc.pid
			}
			if fallback == 0 && dc.band == band {
				fallback = dc.pid
			}
		}
		return fallback
	}

	results := make([]WindowItem, 0, 32)
	seen := make(map[uintptr]bool, 64)

	inspect := func(hwnd uintptr) {
		if hwnd == 0 || seen[hwnd] {
			return
		}
		seen[hwnd] = true
		vis, _, _ := procIsWindowVisible.Call(hwnd)
		if vis == 0 {
			return
		}
		cls := getClassName(hwnd)
		iconicVal, _, _ := procIsIconic.Call(hwnd)
		minimized := iconicVal != 0
		band := getBand(hwnd)
		title := strings.TrimSpace(getWindowText(hwnd))

		var pid uint32
		procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
		realPid := pid
		isUwpFrame := cls == "ApplicationFrameWindow"
		isCoreWin := cls == "Windows.UI.Core.CoreWindow"
		if isUwpFrame {
			if cpid := findUwpChildPid(hwnd, pid); cpid != 0 {
				realPid = cpid
			} else if band == 8 || minimized {
				if dpid := findDetachedCorePid(pid, band, title); dpid != 0 {
					realPid = dpid
				}
			}
		}

		var cloaked uint32
		if hr, _, _ := procDwmGetWindowAttribute.Call(hwnd, DWMWA_CLOAKED, uintptr(unsafe.Pointer(&cloaked)), unsafe.Sizeof(cloaked)); hr == 0 && cloaked != 0 {
			isActiveMinimizedUwp := isUwpFrame && minimized && realPid != pid
			isBgFullscreenUwp := band == 8 && ((isUwpFrame && realPid != pid) || (isCoreWin && title != ""))
			if !isActiveMinimizedUwp && !isBgFullscreenUwp {
				return
			}
		}
		if isUwpFrame && realPid == pid {
			return
		}

		var rc RECT
		if minimized {
			var wp WINDOWPLACEMENT
			wp.Length = uint32(unsafe.Sizeof(wp))
			if ok, _, _ := procGetWindowPlacement.Call(hwnd, uintptr(unsafe.Pointer(&wp))); ok != 0 {
				rc = wp.RcNormalPosition
			} else if ok2, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rc))); ok2 == 0 {
				return
			}
		} else {
			hr, _, _ := procDwmGetWindowAttribute.Call(hwnd, dwmwaExtendedFrameBounds, uintptr(unsafe.Pointer(&rc)), unsafe.Sizeof(rc))
			if hr != 0 || (rc.Right-rc.Left) < 80 || (rc.Bottom-rc.Top) < 60 {
				if ok, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rc))); ok == 0 {
					return
				}
			}
		}
		w := rc.Right - rc.Left
		h := rc.Bottom - rc.Top
		if !minimized && (w < 80 || h < 60) {
			return
		}

		isFullscreen := false
		if !minimized {
			hMon, _, _ := procMonitorFromWindow.Call(hwnd, monitorDefaultToNull)
			if hMon != 0 {
				var mi MONITORINFO
				mi.CbSize = uint32(unsafe.Sizeof(mi))
				if ok, _, _ := procGetMonitorInfoW.Call(hMon, uintptr(unsafe.Pointer(&mi))); ok != 0 {
					mw := mi.RcMonitor.Right - mi.RcMonitor.Left
					mh := mi.RcMonitor.Bottom - mi.RcMonitor.Top
					if mw >= 640 && mh >= 360 && w >= mw-12 && h >= mh-12 {
						isFullscreen = true
					}
				}
			}
			if band > 1 && (isUwpFrame || isCoreWin) && w >= 640 && h >= 360 {
				isFullscreen = true
			}
		}

		gwlIdx := int32(GWL_EXSTYLE)
		exStyle, _, _ := procGetWindowLongPtrW.Call(hwnd, uintptr(gwlIdx))
		isTool := (exStyle & WS_EX_TOOLWINDOW) != 0
		isApp := (exStyle & wsExAppWindow) != 0
		isOverlay := ((exStyle & wsExNoActivate) != 0) || ((exStyle & wsExTransparent) != 0)
		if isTool && !isApp && !(isFullscreen && !isOverlay) {
			return
		}

		owner, _, _ := procGetWindow.Call(hwnd, gwOwner)
		if owner != 0 && !isApp && !isFullscreen {
			if ovis, _, _ := procIsWindowVisible.Call(owner); ovis != 0 {
				var orc RECT
				if ok, _, _ := procGetWindowRect.Call(owner, uintptr(unsafe.Pointer(&orc))); ok != 0 && (orc.Right-orc.Left) >= 80 && (orc.Bottom-orc.Top) >= 60 {
					return
				}
			}
		}

		if title == "" && isFullscreen && !isUwpFrame && owner != 0 {
			title = strings.TrimSpace(getWindowText(owner))
		}
		if title == "" && (!isFullscreen || isUwpFrame) {
			return
		}

		results = append(results, WindowItem{
			Hwnd:        fmt.Sprintf("0x%X", uint64(hwnd)),
			HwndDec:     int64(hwnd),
			Title:       title,
			ClassName:   cls,
			Pid:         realPid,
			ProcessName: procNames[realPid],
			X:           rc.Left,
			Y:           rc.Top,
			Width:       w,
			Height:      h,
			Minimized:   minimized,
			Fullscreen:  isFullscreen,
			Band:        band,
		})
	}

	enumCb := syscall.NewCallback(func(hwnd, lp uintptr) uintptr {
		inspect(hwnd)
		return 1
	})
	procEnumWindows.Call(enumCb, 0)

	var cur uintptr
	for g := 0; g < 64; g++ {
		cur, _, _ = procFindWindowExW.Call(0, cur, uintptr(unsafe.Pointer(clsAppFrame)), 0)
		if cur == 0 {
			break
		}
		inspect(cur)
	}
	cur = 0
	for g := 0; g < 64; g++ {
		cur, _, _ = procFindWindowExW.Call(0, cur, uintptr(unsafe.Pointer(clsCoreWin)), 0)
		if cur == 0 {
			break
		}
		inspect(cur)
	}
	return results
}

func main() {
	setupProcessJobObject()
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
			"queryMethod":     dev.QueryMethod,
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
			method, pnpOut, pnpErr := setVddDeviceEnabled(dev.InstanceID, false)
			after := findVddDevice()
			for i := 0; i < 6 && !strings.EqualFold(after.Status, "Disabled"); i++ {
				time.Sleep(250 * time.Millisecond)
				after = findVddDevice()
			}
			if !strings.EqualFold(after.Status, "Disabled") {
				psOut, psErr := runPsPnpAction("Disable", dev.InstanceID)
				time.Sleep(400 * time.Millisecond)
				after = findVddDevice()
				if strings.EqualFold(after.Status, "Disabled") {
					method = "powershell"
					pnpErr = nil
					pnpOut = psOut
				} else if psErr != nil && pnpOut == "" {
					pnpOut = psOut
				}
			}
			ok := strings.EqualFold(after.Status, "Disabled")
			out := map[string]any{
				"ok":           ok,
				"count":        0,
				"rescued":      rescued.Rescued,
				"windows":      rescued.Windows,
				"deviceStatus": after.Status,
				"method":       method,
			}
			if !ok {
				detail := pnpOut
				if detail == "" && pnpErr != nil {
					detail = pnpErr.Error()
				}
				out["error"] = fmt.Sprintf("VDD disable failed (status=%s, run start.bat as Administrator): %s", after.Status, detail)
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
			_, disOut, disErr := setVddDeviceEnabled(dev.InstanceID, false)
			disCheck := findVddDevice()
			if disErr != nil && !strings.EqualFold(disCheck.Status, "Disabled") {
				_, _ = runPsPnpAction("Disable", dev.InstanceID)
				disCheck = findVddDevice()
			}
			if !strings.EqualFold(disCheck.Status, "Disabled") {
				out := map[string]any{
					"ok":           false,
					"count":        n,
					"deviceStatus": disCheck.Status,
					"error":        fmt.Sprintf("VDD disable failed before reload (run as Administrator): %s", disOut),
				}
				_ = json.NewEncoder(os.Stdout).Encode(out)
				os.Exit(1)
			}
			time.Sleep(700 * time.Millisecond)
		}
		// Measure physical monitor count while VDD is disabled so multi-monitor & headless PCs calculate targetMons accurately!
		baseMons := getActiveMonitorCount()

		method, pnpOut, pnpErr := setVddDeviceEnabled(dev.InstanceID, true)
		mid := findVddDevice()
		if pnpErr != nil || !strings.EqualFold(mid.Status, "Started") {
			// Fallback to PowerShell Enable-PnpDevice if SetupAPI & pnputil timed out or failed
			psOut, psErr := runPsPnpAction("Enable", dev.InstanceID)
			if psErr == nil {
				method = "powershell"
				pnpErr = nil
				pnpOut = psOut
			} else if pnpOut == "" {
				pnpOut = psOut
			}
		}

		// Wait up to 6s for PnP virtual monitor enumeration, and apply Windows EXTEND topology if needed
		targetMons := baseMons + n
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
			"method":         method,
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
		x, e1 := strconv.Atoi(os.Args[2])
		y, e2 := strconv.Atoi(os.Args[3])
		sw, e3 := strconv.Atoi(os.Args[4])
		sh, e4 := strconv.Atoi(os.Args[5])
		dw, e5 := strconv.Atoi(os.Args[6])
		dh, e6 := strconv.Atoi(os.Args[7])
		if e1 != nil || e2 != nil || e3 != nil || e4 != nil || e5 != nil || e6 != nil {
			fmt.Println(`{"ok":false,"error":"invalid numeric thumb arguments"}`)
			os.Exit(1)
		}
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

	case "list-displays":
		_ = json.NewEncoder(os.Stdout).Encode(listDisplaysNative())

	case "list-windows":
		_ = json.NewEncoder(os.Stdout).Encode(listWindowsNative())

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

	case "optimize-xml":
		changed, err := optimizeVddXmlFile(VDD_XML_PATH)
		out := map[string]any{"ok": err == nil, "changed": changed, "path": VDD_XML_PATH}
		if err != nil {
			out["error"] = err.Error()
		}
		_ = json.NewEncoder(os.Stdout).Encode(out)
		if err != nil {
			os.Exit(1)
		}

	case "wlan-scan":
		if len(os.Args) < 3 {
			fmt.Println(`{"ok":false,"error":"usage: vdd-helper wlan-scan [off|on]"}`)
			os.Exit(1)
		}
		arg := strings.ToLower(strings.TrimSpace(os.Args[2]))
		enable := arg == "on" || arg == "1" || arg == "true"
		updated, total, err := setWlanBackgroundScan(enable)
		out := map[string]any{
			"ok":         err == nil,
			"enabled":    enable,
			"updated":    updated,
			"interfaces": total,
		}
		if err != nil {
			out["error"] = err.Error()
		}
		_ = json.NewEncoder(os.Stdout).Encode(out)
		if err != nil {
			os.Exit(1)
		}

	default:
		fmt.Printf(`{"ok":false,"error":"unknown action %s"}`+"\n", strings.ReplaceAll(action, `"`, `\"`))
		os.Exit(1)
	}
}
