package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

var (
	combase = syscall.NewLazyDLL("combase.dll")
	d3d11   = syscall.NewLazyDLL("d3d11.dll")
	user32  = syscall.NewLazyDLL("user32.dll")
	gdi32   = syscall.NewLazyDLL("gdi32.dll")
	dwmapi   = syscall.NewLazyDLL("dwmapi.dll")
	winmm    = syscall.NewLazyDLL("winmm.dll")
	kernel32 = syscall.NewLazyDLL("kernel32.dll")

	procRoInitialize                         = combase.NewProc("RoInitialize")
	procRoUninitialize                       = combase.NewProc("RoUninitialize")
	procRoGetActivationFactory               = combase.NewProc("RoGetActivationFactory")
	procWindowsCreateString                  = combase.NewProc("WindowsCreateString")
	procWindowsDeleteString                  = combase.NewProc("WindowsDeleteString")
	procD3D11CreateDevice                    = d3d11.NewProc("D3D11CreateDevice")
	procCreateDirect3D11DeviceFromDXGIDevice = d3d11.NewProc("CreateDirect3D11DeviceFromDXGIDevice")

	procSetDpiAwarenessCtx    = user32.NewProc("SetProcessDpiAwarenessContext")
	procIsWindow              = user32.NewProc("IsWindow")
	procIsIconic              = user32.NewProc("IsIconic")
	procGetWindowRect         = user32.NewProc("GetWindowRect")
	procGetClientRect         = user32.NewProc("GetClientRect")
	procPrintWindow           = user32.NewProc("PrintWindow")
	procGetDC                 = user32.NewProc("GetDC")
	procReleaseDC             = user32.NewProc("ReleaseDC")
	procCreateCompatibleDC    = gdi32.NewProc("CreateCompatibleDC")
	procDeleteDC              = gdi32.NewProc("DeleteDC")
	procCreateDIBSection      = gdi32.NewProc("CreateDIBSection")
	procSelectObject          = gdi32.NewProc("SelectObject")
	procDeleteObject          = gdi32.NewProc("DeleteObject")
	procDwmGetWindowAttr      = dwmapi.NewProc("DwmGetWindowAttribute")
	procTimeBeginPeriod       = winmm.NewProc("timeBeginPeriod")
	procTimeEndPeriod         = winmm.NewProc("timeEndPeriod")
	procGetCurrentProcess     = kernel32.NewProc("GetCurrentProcess")
	procSetPriorityClass      = kernel32.NewProc("SetPriorityClass")
	procSetProcessInformation = kernel32.NewProc("SetProcessInformation")
)

type GUID struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]byte
}

var (
	IID_IDXGIDevice                        = GUID{0x54EC77FA, 0x1377, 0x44E6, [8]byte{0x8C, 0x32, 0x88, 0xFD, 0x5F, 0x44, 0xC8, 0x4C}}
	IID_ID3D11Multithread                  = GUID{0x9B7E4E00, 0x342C, 0x4106, [8]byte{0xA1, 0x9F, 0x4F, 0x27, 0x04, 0xF6, 0x89, 0xF0}}
	IID_ID3D11Texture2D                    = GUID{0x6F15AAF2, 0xD208, 0x4E89, [8]byte{0x9A, 0xB4, 0x48, 0x95, 0x35, 0xD3, 0x4F, 0x9C}}
	IID_IDirect3DDxgiInterfaceAccess       = GUID{0xA9B3D012, 0x3DF2, 0x4EE3, [8]byte{0xB8, 0xD1, 0x86, 0x95, 0xF4, 0x57, 0xD3, 0xC1}}
	IID_IGraphicsCaptureItem               = GUID{0x79C3F95B, 0x31F7, 0x4EC2, [8]byte{0xA4, 0x64, 0x63, 0x2E, 0xF5, 0xD3, 0x07, 0x60}}
	IID_IGraphicsCaptureItemInterop        = GUID{0x3628E81B, 0x3CAC, 0x4C60, [8]byte{0xB7, 0xF4, 0x23, 0xCE, 0x0E, 0x0C, 0x33, 0x56}}
	IID_IDirect3D11CaptureFramePoolStatics2 = GUID{0x589B103F, 0x6BBC, 0x5DF5, [8]byte{0xA9, 0x91, 0x02, 0xE2, 0x8B, 0x3B, 0x66, 0xD5}}
	IID_IGraphicsCaptureSession2           = GUID{0x2C39AE40, 0x7D2E, 0x5044, [8]byte{0x80, 0x4E, 0x8B, 0x67, 0x99, 0xD4, 0xCF, 0x9E}}
	IID_IGraphicsCaptureSession3           = GUID{0xF2CDD966, 0x22AE, 0x5EA1, [8]byte{0x95, 0x96, 0x39, 0x28, 0x91, 0x14, 0xD6, 0xB4}}
	IID_IClosable                          = GUID{0x30D5A829, 0x7FA4, 0x4026, [8]byte{0x83, 0xBB, 0xD7, 0x5B, 0xAE, 0x4E, 0xA9, 0x9E}}
)

const (
	RO_INIT_MULTITHREADED            = 1
	D3D_DRIVER_TYPE_HARDWARE         = 1
	D3D11_CREATE_DEVICE_BGRA_SUPPORT = 0x20
	D3D11_SDK_VERSION                = 7
	DXGI_FORMAT_B8G8R8A8_UNORM       = 87
	D3D11_USAGE_STAGING              = 3
	D3D11_CPU_ACCESS_READ            = 0x20000
	D3D11_MAP_READ                   = 1
	PW_RENDERFULLCONTENT             = 2
	DWMWA_EXTENDED_FRAME_BOUNDS              = 9
	BI_RGB                                   = 0
	DIB_RGB_COLORS                           = 0
	ABOVE_NORMAL_PRIORITY_CLASS              = 0x00008000
	ProcessPowerThrottling                   = 4
	PROCESS_POWER_THROTTLING_CURRENT_VERSION = 1
	PROCESS_POWER_THROTTLING_EXECUTION_SPEED = 0x1
)

type PROCESS_POWER_THROTTLING_STATE struct {
	Version     uint32
	ControlMask uint32
	StateMask   uint32
}

// boostProcessPriority prevents Windows 11 Foreground Priority Boost / EcoQoS from starving
// background window capture whenever the user switches windows or plays/works on the PC.
func boostProcessPriority() {
	curProc, _, _ := procGetCurrentProcess.Call()
	if curProc == 0 {
		return
	}
	_, _, _ = procSetPriorityClass.Call(curProc, ABOVE_NORMAL_PRIORITY_CLASS)
	if procSetProcessInformation.Find() == nil {
		st := PROCESS_POWER_THROTTLING_STATE{
			Version:     PROCESS_POWER_THROTTLING_CURRENT_VERSION,
			ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
			StateMask:   0,
		}
		_, _, _ = procSetProcessInformation.Call(curProc, ProcessPowerThrottling, uintptr(unsafe.Pointer(&st)), unsafe.Sizeof(st))
	}
}

type D3D11_TEXTURE2D_DESC struct {
	Width          uint32
	Height         uint32
	MipLevels      uint32
	ArraySize      uint32
	Format         uint32
	SampleCount    uint32
	SampleQuality  uint32
	Usage          uint32
	BindFlags      uint32
	CPUAccessFlags uint32
	MiscFlags      uint32
}

type D3D11_MAPPED_SUBRESOURCE struct {
	PData      uintptr
	RowPitch   uint32
	DepthPitch uint32
}

type RECT struct {
	Left, Top, Right, Bottom int32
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

func hrFailed(hr uintptr) bool {
	return int32(uint32(hr)) < 0
}

func vtable(obj uintptr, idx uintptr) uintptr {
	vt := *(*uintptr)(unsafe.Pointer(obj))
	return *(*uintptr)(unsafe.Pointer(vt + idx*unsafe.Sizeof(uintptr(0))))
}

func comRelease(obj uintptr) {
	if obj != 0 {
		syscall.SyscallN(vtable(obj, 2), obj)
	}
}

func comQueryInterface(obj uintptr, iid *GUID) (uintptr, uintptr) {
	var out uintptr
	hr, _, _ := syscall.SyscallN(vtable(obj, 0), obj, uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(&out)))
	return out, hr
}

func comCloseAndRelease(obj uintptr) {
	if obj == 0 {
		return
	}
	if closable, hr := comQueryInterface(obj, &IID_IClosable); !hrFailed(hr) && closable != 0 {
		syscall.SyscallN(vtable(closable, 6), closable) // IClosable::Close
		comRelease(closable)
	}
	comRelease(obj)
}

func makeHString(s string) (uintptr, error) {
	u16, err := syscall.UTF16FromString(s)
	if err != nil {
		return 0, err
	}
	var hstr uintptr
	hr, _, _ := procWindowsCreateString.Call(uintptr(unsafe.Pointer(&u16[0])), uintptr(len(u16)-1), uintptr(unsafe.Pointer(&hstr)))
	if hrFailed(hr) {
		return 0, fmt.Errorf("WindowsCreateString(%s) failed: 0x%x", s, uint32(hr))
	}
	return hstr, nil
}

func packSizeInt32(w, h int32) uintptr {
	return uintptr(uint64(uint32(w)) | (uint64(uint32(h)) << 32))
}

func unpackSizeInt32(packed uint64) (int32, int32) {
	return int32(uint32(packed & 0xFFFFFFFF)), int32(uint32(packed >> 32))
}

func parseHwnd(raw string) (uintptr, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, fmt.Errorf("empty hwnd")
	}
	base := 10
	if strings.HasPrefix(s, "0x") || strings.HasPrefix(s, "0X") {
		s = s[2:]
		base = 16
	}
	v, err := strconv.ParseUint(s, base, 64)
	if err != nil || v == 0 {
		return 0, fmt.Errorf("invalid hwnd %q", raw)
	}
	return uintptr(v), nil
}

// blitLetterboxBGRA copies or scales src BGRA (srcW x srcH, srcPitch bytes/row) into dst BGRA (dstW x dstH),
// preserving aspect ratio centered on a black canvas so window resizes NEVER break the FFmpeg video pipe!
func blitLetterboxBGRA(dst []byte, dstW, dstH int, src []byte, srcW, srcH, srcPitch int) {
	if dstW <= 0 || dstH <= 0 || srcW <= 0 || srcH <= 0 {
		return
	}
	// Fast path: exact 1:1 dimensions (e.g. maximized 1920x1080 window) -> pure row memcpy!
	if srcW == dstW && srcH == dstH {
		rowBytes := dstW * 4
		if srcPitch == rowBytes {
			copy(dst[:dstH*rowBytes], src[:dstH*rowBytes])
			return
		}
		for y := 0; y < dstH; y++ {
			sOff := y * srcPitch
			dOff := y * rowBytes
			if sOff+rowBytes <= len(src) && dOff+rowBytes <= len(dst) {
				copy(dst[dOff:dOff+rowBytes], src[sOff:sOff+rowBytes])
			}
		}
		return
	}

	// Compute aspect-preserving target rectangle centered in dstW x dstH
	var outW, outH int
	if int64(srcW)*int64(dstH) >= int64(dstW)*int64(srcH) {
		outW = dstW
		outH = int(int64(srcH) * int64(dstW) / int64(srcW))
	} else {
		outH = dstH
		outW = int(int64(srcW) * int64(dstH) / int64(srcH))
	}
	if outW < 2 {
		outW = 2
	}
	if outH < 2 {
		outH = 2
	}
	if outW > dstW {
		outW = dstW
	}
	if outH > dstH {
		outH = dstH
	}
	offX := (dstW - outW) / 2
	offY := (dstH - outH) / 2

	clear(dst)

	// Fast nearest-neighbor (32-bit pixel copy) keeps CPU usage near 0% for resized windows while keeping text razor-sharp
	dstStride := dstW * 4
	xMap := make([]int, outW)
	for dx := 0; dx < outW; dx++ {
		sx := int(int64(dx) * int64(srcW) / int64(outW))
		if sx >= srcW {
			sx = srcW - 1
		}
		xMap[dx] = sx * 4
	}
	for dy := 0; dy < outH; dy++ {
		sy := int(int64(dy) * int64(srcH) / int64(outH))
		if sy >= srcH {
			sy = srcH - 1
		}
		sRow := sy * srcPitch
		dRow := (offY+dy)*dstStride + offX*4
		if sRow+srcW*4 > len(src) || dRow+outW*4 > len(dst) {
			continue
		}
		for dx := 0; dx < outW; dx++ {
			sp := sRow + xMap[dx]
			dp := dRow + dx*4
			dst[dp] = src[sp]
			dst[dp+1] = src[sp+1]
			dst[dp+2] = src[sp+2]
			dst[dp+3] = 0xFF
		}
	}
}

func fillNV12Black(dst []byte, w, h int) {
	yLen := w * h
	if len(dst) < yLen+yLen/2 {
		return
	}
	yPlane := dst[:yLen]
	uvPlane := dst[yLen : yLen+yLen/2]
	for i := range yPlane {
		yPlane[i] = 16
	}
	for i := range uvPlane {
		uvPlane[i] = 128
	}
}

// blitLetterboxBGRAtoNV12 converts & scales src BGRA directly into BT.709 TV-range NV12 (1.5 bytes/pixel)
// across multiple CPU cores in a single pass — 2.67x smaller pipe bandwidth and native GPU NVENC/AMF/QSV format!
func blitLetterboxBGRAtoNV12(dst []byte, dstW, dstH int, src []byte, srcW, srcH, srcPitch int) {
	if dstW <= 0 || dstH <= 0 || srcW <= 0 || srcH <= 0 {
		return
	}
	yLen := dstW * dstH
	if len(dst) < yLen+yLen/2 {
		return
	}

	var outW, outH int
	if srcW == dstW && srcH == dstH {
		outW, outH = dstW, dstH
	} else if int64(srcW)*int64(dstH) >= int64(dstW)*int64(srcH) {
		outW = dstW
		outH = int(int64(srcH) * int64(dstW) / int64(srcW))
	} else {
		outH = dstH
		outW = int(int64(srcW) * int64(dstH) / int64(srcH))
	}
	outW &^= 1
	outH &^= 1
	if outW < 2 {
		outW = 2
	}
	if outH < 2 {
		outH = 2
	}
	if outW > dstW {
		outW = dstW
	}
	if outH > dstH {
		outH = dstH
	}
	offX := ((dstW - outW) / 2) &^ 1
	offY := ((dstH - outH) / 2) &^ 1

	yPlane := dst[:yLen]
	uvPlane := dst[yLen : yLen+yLen/2]

	if outW < dstW || outH < dstH {
		fillNV12Black(dst, dstW, dstH)
	}

	xMap := make([]int, outW)
	if srcW == outW {
		for dx := 0; dx < outW; dx++ {
			xMap[dx] = dx * 4
		}
	} else {
		for dx := 0; dx < outW; dx++ {
			sx := int(int64(dx) * int64(srcW) / int64(outW))
			if sx >= srcW {
				sx = srcW - 1
			}
			xMap[dx] = sx * 4
		}
	}

	totalPairs := outH / 2
	workers := runtime.NumCPU()
	if workers > 4 {
		workers = 4
	}
	if workers < 1 {
		workers = 1
	}
	if totalPairs < workers*8 {
		workers = 1
	}

	runBand := func(pStart, pEnd int) {
		for pair := pStart; pair < pEnd; pair++ {
			dy0 := pair * 2
			dy1 := dy0 + 1
			var sy0, sy1 int
			if srcH == outH {
				sy0, sy1 = dy0, dy1
			} else {
				sy0 = int(int64(dy0) * int64(srcH) / int64(outH))
				sy1 = int(int64(dy1) * int64(srcH) / int64(outH))
				if sy0 >= srcH {
					sy0 = srcH - 1
				}
				if sy1 >= srcH {
					sy1 = srcH - 1
				}
			}
			sRow0 := sy0 * srcPitch
			sRow1 := sy1 * srcPitch
			if sRow0+srcW*4 > len(src) || sRow1+srcW*4 > len(src) {
				continue
			}
			yRow0 := (offY+dy0)*dstW + offX
			yRow1 := (offY+dy1)*dstW + offX
			uvRow := ((offY+dy0)/2)*dstW + offX

			for dx := 0; dx < outW; dx += 2 {
				xm0 := xMap[dx]
				xm1 := xMap[dx+1]
				p00 := sRow0 + xm0
				p01 := sRow0 + xm1
				p10 := sRow1 + xm0
				p11 := sRow1 + xm1

				b00, g00, r00 := int(src[p00]), int(src[p00+1]), int(src[p00+2])
				b01, g01, r01 := int(src[p01]), int(src[p01+1]), int(src[p01+2])
				b10, g10, r10 := int(src[p10]), int(src[p10+1]), int(src[p10+2])
				b11, g11, r11 := int(src[p11]), int(src[p11+1]), int(src[p11+2])

				yPlane[yRow0+dx] = byte(((47*r00 + 157*g00 + 16*b00 + 128) >> 8) + 16)
				yPlane[yRow0+dx+1] = byte(((47*r01 + 157*g01 + 16*b01 + 128) >> 8) + 16)
				yPlane[yRow1+dx] = byte(((47*r10 + 157*g10 + 16*b10 + 128) >> 8) + 16)
				yPlane[yRow1+dx+1] = byte(((47*r11 + 157*g11 + 16*b11 + 128) >> 8) + 16)

				rAvg := (r00 + r01 + r10 + r11 + 2) >> 2
				gAvg := (g00 + g01 + g10 + g11 + 2) >> 2
				bAvg := (b00 + b01 + b10 + b11 + 2) >> 2
				uvPlane[uvRow+dx] = byte(((-26*rAvg - 87*gAvg + 112*bAvg + 128) >> 8) + 128)
				uvPlane[uvRow+dx+1] = byte(((112*rAvg - 102*gAvg - 10*bAvg + 128) >> 8) + 128)
			}
		}
	}

	if workers == 1 {
		runBand(0, totalPairs)
		return
	}
	var wg sync.WaitGroup
	wg.Add(workers)
	for w := 0; w < workers; w++ {
		start := (w * totalPairs) / workers
		end := ((w + 1) * totalPairs) / workers
		go func(a, b int) {
			defer wg.Done()
			runBand(a, b)
		}(start, end)
	}
	wg.Wait()
}

// ===== WGC Capturer (Windows 10 1903+ / Windows 11 — Occluded Window GPU Capture!) =====
type wgcCapturer struct {
	hwnd        uintptr
	d3dDevice   uintptr
	d3dCtx      uintptr
	winrtDevice uintptr
	item        uintptr
	framePool   uintptr
	session     uintptr
	stagingTex  uintptr
	stagingW    uint32
	stagingH    uint32
	poolW       int32
	poolH       int32
}

func newWgcCapturer(hwnd uintptr, drawCursor bool, hideBorder bool) (*wgcCapturer, error) {
	var d3dDev, d3dCtx uintptr
	var featLevel uint32
	hr, _, _ := procD3D11CreateDevice.Call(
		0,
		D3D_DRIVER_TYPE_HARDWARE,
		0,
		D3D11_CREATE_DEVICE_BGRA_SUPPORT,
		0,
		0,
		D3D11_SDK_VERSION,
		uintptr(unsafe.Pointer(&d3dDev)),
		uintptr(unsafe.Pointer(&featLevel)),
		uintptr(unsafe.Pointer(&d3dCtx)),
	)
	if hrFailed(hr) || d3dDev == 0 || d3dCtx == 0 {
		return nil, fmt.Errorf("D3D11CreateDevice failed: 0x%x", uint32(hr))
	}

	c := &wgcCapturer{
		hwnd:      hwnd,
		d3dDevice: d3dDev,
		d3dCtx:    d3dCtx,
	}
	ok := false
	defer func() {
		if !ok {
			c.Close()
		}
	}()

	// Enable D3D11 multithread protection (required for CreateFreeThreaded WGC background compositor thread!)
	// ID3D11Multithread vtable: 0=QI, 1=AddRef, 2=Release, 3=Enter, 4=Leave, 5=SetMultithreadProtected, 6=GetMultithreadProtected
	if mt, mhr := comQueryInterface(d3dCtx, &IID_ID3D11Multithread); !hrFailed(mhr) && mt != 0 {
		syscall.SyscallN(vtable(mt, 5), mt, 1) // ID3D11Multithread::SetMultithreadProtected(TRUE)
		comRelease(mt)
	}

	dxgiDev, hr := comQueryInterface(d3dDev, &IID_IDXGIDevice)
	if hrFailed(hr) || dxgiDev == 0 {
		return nil, fmt.Errorf("QI IDXGIDevice failed: 0x%x", uint32(hr))
	}
	hr, _, _ = procCreateDirect3D11DeviceFromDXGIDevice.Call(dxgiDev, uintptr(unsafe.Pointer(&c.winrtDevice)))
	comRelease(dxgiDev)
	if hrFailed(hr) || c.winrtDevice == 0 {
		return nil, fmt.Errorf("CreateDirect3D11DeviceFromDXGIDevice failed: 0x%x", uint32(hr))
	}

	// Create GraphicsCaptureItem for HWND via IGraphicsCaptureItemInterop::CreateForWindow
	itemClass, err := makeHString("Windows.Graphics.Capture.GraphicsCaptureItem")
	if err != nil {
		return nil, err
	}
	var itemInterop uintptr
	hr, _, _ = procRoGetActivationFactory.Call(itemClass, uintptr(unsafe.Pointer(&IID_IGraphicsCaptureItemInterop)), uintptr(unsafe.Pointer(&itemInterop)))
	procWindowsDeleteString.Call(itemClass)
	if hrFailed(hr) || itemInterop == 0 {
		return nil, fmt.Errorf("RoGetActivationFactory(GraphicsCaptureItem) failed: 0x%x", uint32(hr))
	}
	hr, _, _ = syscall.SyscallN(
		vtable(itemInterop, 3), // IGraphicsCaptureItemInterop::CreateForWindow
		itemInterop,
		hwnd,
		uintptr(unsafe.Pointer(&IID_IGraphicsCaptureItem)),
		uintptr(unsafe.Pointer(&c.item)),
	)
	comRelease(itemInterop)
	if hrFailed(hr) || c.item == 0 {
		return nil, fmt.Errorf("CreateForWindow(0x%X) failed: 0x%x", hwnd, uint32(hr))
	}

	// Query initial item SizeInt32 via IGraphicsCaptureItem::get_Size (vtable index 7)
	var sizePacked uint64
	hr, _, _ = syscall.SyscallN(vtable(c.item, 7), c.item, uintptr(unsafe.Pointer(&sizePacked)))
	if hrFailed(hr) {
		return nil, fmt.Errorf("GraphicsCaptureItem::get_Size failed: 0x%x", uint32(hr))
	}
	w, h := unpackSizeInt32(sizePacked)
	if w < 2 || h < 2 {
		w, h = 640, 360
	}
	c.poolW, c.poolH = w, h

	// Create free-threaded frame pool (zero DispatcherQueue required!)
	poolClass, err := makeHString("Windows.Graphics.Capture.Direct3D11CaptureFramePool")
	if err != nil {
		return nil, err
	}
	var poolStatics2 uintptr
	hr, _, _ = procRoGetActivationFactory.Call(poolClass, uintptr(unsafe.Pointer(&IID_IDirect3D11CaptureFramePoolStatics2)), uintptr(unsafe.Pointer(&poolStatics2)))
	procWindowsDeleteString.Call(poolClass)
	if hrFailed(hr) || poolStatics2 == 0 {
		return nil, fmt.Errorf("RoGetActivationFactory(FramePoolStatics2) failed: 0x%x", uint32(hr))
	}
	hr, _, _ = syscall.SyscallN(
		vtable(poolStatics2, 6), // IDirect3D11CaptureFramePoolStatics2::CreateFreeThreaded
		poolStatics2,
		c.winrtDevice,
		DXGI_FORMAT_B8G8R8A8_UNORM,
		2, // double buffer
		packSizeInt32(w, h),
		uintptr(unsafe.Pointer(&c.framePool)),
	)
	comRelease(poolStatics2)
	if hrFailed(hr) || c.framePool == 0 {
		return nil, fmt.Errorf("CreateFreeThreaded failed: 0x%x", uint32(hr))
	}

	// CreateCaptureSession (vtable index 10 on IDirect3D11CaptureFramePool)
	hr, _, _ = syscall.SyscallN(vtable(c.framePool, 10), c.framePool, c.item, uintptr(unsafe.Pointer(&c.session)))
	if hrFailed(hr) || c.session == 0 {
		return nil, fmt.Errorf("CreateCaptureSession failed: 0x%x", uint32(hr))
	}

	// Configure cursor visibility (Windows 10 2004+ / Windows 11)
	if sess2, qhr := comQueryInterface(c.session, &IID_IGraphicsCaptureSession2); !hrFailed(qhr) && sess2 != 0 {
		var curVal uintptr
		if drawCursor {
			curVal = 1
		}
		syscall.SyscallN(vtable(sess2, 7), sess2, curVal) // put_IsCursorCaptureEnabled
		comRelease(sess2)
	}

	// Disable yellow capture border on Windows 11 (IGraphicsCaptureSession3::put_IsBorderRequired = false)
	if hideBorder {
		if sess3, qhr := comQueryInterface(c.session, &IID_IGraphicsCaptureSession3); !hrFailed(qhr) && sess3 != 0 {
			syscall.SyscallN(vtable(sess3, 7), sess3, 0) // put_IsBorderRequired(false)
			comRelease(sess3)
		}
	}

	// StartCapture (vtable index 6 on IGraphicsCaptureSession)
	hr, _, _ = syscall.SyscallN(vtable(c.session, 6), c.session)
	if hrFailed(hr) {
		return nil, fmt.Errorf("StartCapture failed: 0x%x", uint32(hr))
	}

	ok = true
	return c, nil
}

func (c *wgcCapturer) ensureStaging(w, h uint32) error {
	if c.stagingTex != 0 && c.stagingW == w && c.stagingH == h {
		return nil
	}
	if c.stagingTex != 0 {
		comRelease(c.stagingTex)
		c.stagingTex = 0
	}
	desc := D3D11_TEXTURE2D_DESC{
		Width:          w,
		Height:         h,
		MipLevels:      1,
		ArraySize:      1,
		Format:         DXGI_FORMAT_B8G8R8A8_UNORM,
		SampleCount:    1,
		SampleQuality:  0,
		Usage:          D3D11_USAGE_STAGING,
		BindFlags:      0,
		CPUAccessFlags: D3D11_CPU_ACCESS_READ,
		MiscFlags:      0,
	}
	hr, _, _ := syscall.SyscallN(
		vtable(c.d3dDevice, 5), // ID3D11Device::CreateTexture2D
		c.d3dDevice,
		uintptr(unsafe.Pointer(&desc)),
		0,
		uintptr(unsafe.Pointer(&c.stagingTex)),
	)
	if hrFailed(hr) || c.stagingTex == 0 {
		return fmt.Errorf("CreateTexture2D staging(%dx%d) failed: 0x%x", w, h, uint32(hr))
	}
	c.stagingW = w
	c.stagingH = h
	return nil
}

// grabFrame drains the latest available frame from WGC framePool into dst canvas (BGRA or NV12).
// Returns (gotNewFrame, srcW, srcH, err).
func (c *wgcCapturer) grabFrame(dst []byte, dstW, dstH int, isNV12 bool) (bool, int, int, error) {
	var latestFrame uintptr
	for drain := 0; drain < 4; drain++ {
		var nextFrame uintptr
		hr, _, _ := syscall.SyscallN(vtable(c.framePool, 7), c.framePool, uintptr(unsafe.Pointer(&nextFrame))) // TryGetNextFrame
		if hrFailed(hr) {
			if latestFrame != 0 {
				comCloseAndRelease(latestFrame)
			}
			return false, 0, 0, fmt.Errorf("TryGetNextFrame failed: 0x%x", uint32(hr))
		}
		if nextFrame == 0 {
			break
		}
		if latestFrame != 0 {
			comCloseAndRelease(latestFrame)
		}
		latestFrame = nextFrame
	}
	if latestFrame == 0 {
		return false, 0, 0, nil
	}
	defer comCloseAndRelease(latestFrame)

	// IDirect3D11CaptureFrame: 6=get_Surface, 7=get_SystemRelativeTime, 8=get_ContentSize
	var contentPacked uint64
	hr, _, _ := syscall.SyscallN(vtable(latestFrame, 8), latestFrame, uintptr(unsafe.Pointer(&contentPacked)))
	if hrFailed(hr) {
		return false, 0, 0, fmt.Errorf("get_ContentSize failed: 0x%x", uint32(hr))
	}
	cw, ch := unpackSizeInt32(contentPacked)

	var surface uintptr
	hr, _, _ = syscall.SyscallN(vtable(latestFrame, 6), latestFrame, uintptr(unsafe.Pointer(&surface)))
	if hrFailed(hr) || surface == 0 {
		return false, 0, 0, fmt.Errorf("get_Surface failed: 0x%x", uint32(hr))
	}
	defer comRelease(surface)

	dxgiAccess, hr := comQueryInterface(surface, &IID_IDirect3DDxgiInterfaceAccess)
	if hrFailed(hr) || dxgiAccess == 0 {
		return false, 0, 0, fmt.Errorf("QI IDirect3DDxgiInterfaceAccess failed: 0x%x", uint32(hr))
	}
	var srcTex uintptr
	hr, _, _ = syscall.SyscallN(vtable(dxgiAccess, 3), dxgiAccess, uintptr(unsafe.Pointer(&IID_ID3D11Texture2D)), uintptr(unsafe.Pointer(&srcTex)))
	comRelease(dxgiAccess)
	if hrFailed(hr) || srcTex == 0 {
		return false, 0, 0, fmt.Errorf("GetInterface(ID3D11Texture2D) failed: 0x%x", uint32(hr))
	}
	defer comRelease(srcTex)

	var desc D3D11_TEXTURE2D_DESC
	syscall.SyscallN(vtable(srcTex, 10), srcTex, uintptr(unsafe.Pointer(&desc))) // ID3D11Texture2D::GetDesc
	if desc.Width < 2 || desc.Height < 2 {
		return false, 0, 0, nil
	}

	if err := c.ensureStaging(desc.Width, desc.Height); err != nil {
		return false, 0, 0, err
	}

	// ID3D11DeviceContext::CopyResource (vtable index 47)
	syscall.SyscallN(vtable(c.d3dCtx, 47), c.d3dCtx, c.stagingTex, srcTex)

	// ID3D11DeviceContext::Map (vtable index 14)
	var mapped D3D11_MAPPED_SUBRESOURCE
	hr, _, _ = syscall.SyscallN(vtable(c.d3dCtx, 14), c.d3dCtx, c.stagingTex, 0, D3D11_MAP_READ, 0, uintptr(unsafe.Pointer(&mapped)))
	if hrFailed(hr) || mapped.PData == 0 {
		return false, 0, 0, fmt.Errorf("Map staging failed: 0x%x", uint32(hr))
	}

	useW := int(desc.Width)
	useH := int(desc.Height)
	if cw > 1 && int(cw) < useW {
		useW = int(cw)
	}
	if ch > 1 && int(ch) < useH {
		useH = int(ch)
	}
	totalBytes := int(mapped.RowPitch) * int(desc.Height)
	srcSlice := unsafe.Slice((*byte)(unsafe.Pointer(mapped.PData)), totalBytes)
	if isNV12 {
		blitLetterboxBGRAtoNV12(dst, dstW, dstH, srcSlice, useW, useH, int(mapped.RowPitch))
	} else {
		blitLetterboxBGRA(dst, dstW, dstH, srcSlice, useW, useH, int(mapped.RowPitch))
	}

	// ID3D11DeviceContext::Unmap (vtable index 15)
	syscall.SyscallN(vtable(c.d3dCtx, 15), c.d3dCtx, c.stagingTex, 0)

	// Recreate frame pool cleanly when window was resized so resolution stays sharp!
	if cw > 1 && ch > 1 && (cw != c.poolW || ch != c.poolH) {
		rhr, _, _ := syscall.SyscallN(
			vtable(c.framePool, 6), // IDirect3D11CaptureFramePool::Recreate
			c.framePool,
			c.winrtDevice,
			DXGI_FORMAT_B8G8R8A8_UNORM,
			2,
			packSizeInt32(cw, ch),
		)
		if hrFailed(rhr) {
			return true, useW, useH, fmt.Errorf("FramePool::Recreate(%dx%d) failed: 0x%x", cw, ch, uint32(rhr))
		}
		c.poolW, c.poolH = cw, ch
	}
	return true, useW, useH, nil
}

func (c *wgcCapturer) Close() {
	if c.stagingTex != 0 {
		comRelease(c.stagingTex)
		c.stagingTex = 0
	}
	if c.session != 0 {
		comCloseAndRelease(c.session)
		c.session = 0
	}
	if c.framePool != 0 {
		comCloseAndRelease(c.framePool)
		c.framePool = 0
	}
	if c.item != 0 {
		comRelease(c.item)
		c.item = 0
	}
	if c.winrtDevice != 0 {
		comRelease(c.winrtDevice)
		c.winrtDevice = 0
	}
	if c.d3dCtx != 0 {
		comRelease(c.d3dCtx)
		c.d3dCtx = 0
	}
	if c.d3dDevice != 0 {
		comRelease(c.d3dDevice)
		c.d3dDevice = 0
	}
}

// ===== Fallback: PrintWindow(PW_RENDERFULLCONTENT) for pre-1903 Windows or restricted HWNDs =====
func grabPrintWindow(hwnd uintptr, dst []byte, dstW, dstH int, isNV12 bool) (bool, int, int) {
	var rc RECT
	hr, _, _ := procDwmGetWindowAttr.Call(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, uintptr(unsafe.Pointer(&rc)), unsafe.Sizeof(rc))
	if hr != 0 {
		ok, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rc)))
		if ok == 0 {
			return false, 0, 0
		}
	}
	w := int(rc.Right - rc.Left)
	h := int(rc.Bottom - rc.Top)
	if w < 16 || h < 16 || w > 7680 || h > 4320 {
		return false, 0, 0
	}

	screenDC, _, _ := procGetDC.Call(0)
	if screenDC == 0 {
		return false, 0, 0
	}
	defer procReleaseDC.Call(0, screenDC)

	memDC, _, _ := procCreateCompatibleDC.Call(screenDC)
	if memDC == 0 {
		return false, 0, 0
	}
	defer procDeleteDC.Call(memDC)

	var bi BITMAPINFO
	bi.BmiHeader.BiSize = uint32(unsafe.Sizeof(bi.BmiHeader))
	bi.BmiHeader.BiWidth = int32(w)
	bi.BmiHeader.BiHeight = -int32(h) // top-down DIB
	bi.BmiHeader.BiPlanes = 1
	bi.BmiHeader.BiBitCount = 32
	bi.BmiHeader.BiCompression = BI_RGB

	var bitsPtr uintptr
	hBmp, _, _ := procCreateDIBSection.Call(memDC, uintptr(unsafe.Pointer(&bi)), DIB_RGB_COLORS, uintptr(unsafe.Pointer(&bitsPtr)), 0, 0)
	if hBmp == 0 || bitsPtr == 0 {
		return false, 0, 0
	}
	defer procDeleteObject.Call(hBmp)

	oldObj, _, _ := procSelectObject.Call(memDC, hBmp)
	defer procSelectObject.Call(memDC, oldObj)

	ok, _, _ := procPrintWindow.Call(hwnd, memDC, PW_RENDERFULLCONTENT)
	if ok == 0 {
		ok, _, _ = procPrintWindow.Call(hwnd, memDC, 0)
		if ok == 0 {
			return false, 0, 0
		}
	}
	raw := unsafe.Slice((*byte)(unsafe.Pointer(bitsPtr)), w*h*4)
	if isNV12 {
		blitLetterboxBGRAtoNV12(dst, dstW, dstH, raw, w, h, w*4)
	} else {
		blitLetterboxBGRA(dst, dstW, dstH, raw, w, h, w*4)
	}
	return true, w, h
}

func main() {
	hwndFlag := flag.String("hwnd", "", "Target window HWND (hex e.g. 0x001204A0 or decimal)")
	widthFlag := flag.Int("width", 1920, "Fixed output frame width")
	heightFlag := flag.Int("height", 1080, "Fixed output frame height")
	fpsFlag := flag.Int("fps", 60, "Target output frame rate (5..120)")
	pixFmtFlag := flag.String("pixfmt", "bgra", "Output raw pixel format: nv12 (recommended, 2.67x faster) or bgra")
	cursorFlag := flag.Bool("cursor", true, "Capture mouse cursor over window")
	hideBorderFlag := flag.Bool("hide-border", true, "Hide Windows 11 yellow capture border")
	probeFlag := flag.Bool("probe", false, "Capture 1 frame and print JSON diagnostic then exit")
	flag.Parse()

	hwnd, err := parseHwnd(*hwndFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "wgc-capture: %v\n", err)
		os.Exit(1)
	}
	outW := *widthFlag &^ 1
	outH := *heightFlag &^ 1
	if outW < 64 || outH < 64 {
		fmt.Fprintf(os.Stderr, "wgc-capture: invalid size %dx%d\n", outW, outH)
		os.Exit(1)
	}
	fps := *fpsFlag
	if fps < 5 {
		fps = 5
	} else if fps > 120 {
		fps = 120
	}
	pixFmt := strings.ToLower(strings.TrimSpace(*pixFmtFlag))
	isNV12 := pixFmt == "nv12"
	if !isNV12 {
		pixFmt = "bgra"
	}

	runtime.LockOSThread()
	boostProcessPriority()
	procSetDpiAwarenessCtx.Call(^uintptr(3)) // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
	procTimeBeginPeriod.Call(1)
	defer procTimeEndPeriod.Call(1)

	procRoInitialize.Call(RO_INIT_MULTITHREADED)
	defer procRoUninitialize.Call()

	isWin, _, _ := procIsWindow.Call(hwnd)
	if isWin == 0 {
		fmt.Fprintf(os.Stderr, "wgc-capture: HWND 0x%X does not exist\n", hwnd)
		os.Exit(3)
	}

	frameSize := outW * outH * 4
	if isNV12 {
		frameSize = outW * outH * 3 / 2
	}

	wgc, wgcErr := newWgcCapturer(hwnd, *cursorFlag, *hideBorderFlag)
	backend := "wgc"
	if wgcErr != nil {
		backend = "printwindow"
		fmt.Fprintf(os.Stderr, "[wgc-capture] WGC init failed (%v), falling back to PrintWindow\n", wgcErr)
	}
	defer func() {
		if wgc != nil {
			wgc.Close()
		}
	}()

	if *probeFlag {
		frameBuf := make([]byte, frameSize)
		if isNV12 {
			fillNV12Black(frameBuf, outW, outH)
		}
		got := false
		srcW, srcH := 0, 0
		var lastErr string
		if wgcErr != nil {
			lastErr = wgcErr.Error()
		}
		deadline := time.Now().Add(1500 * time.Millisecond)
		for time.Now().Before(deadline) {
			if wgc != nil {
				ok, w, h, err := wgc.grabFrame(frameBuf, outW, outH, isNV12)
				if err != nil {
					lastErr = err.Error()
				}
				if ok {
					got = true
					srcW, srcH = w, h
					break
				}
			} else {
				ok, w, h := grabPrintWindow(hwnd, frameBuf, outW, outH, isNV12)
				if ok {
					got = true
					srcW, srcH = w, h
					break
				}
			}
			time.Sleep(15 * time.Millisecond)
		}
		nonZero := 0
		for i := 0; i < len(frameBuf); i += 64 {
			if isNV12 {
				if frameBuf[i] > 20 {
					nonZero++
				}
			} else if frameBuf[i] != 0 || frameBuf[i+1] != 0 || frameBuf[i+2] != 0 {
				nonZero++
			}
		}
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
			"ok":          got,
			"backend":     backend,
			"pixfmt":      pixFmt,
			"hwnd":        fmt.Sprintf("0x%X", hwnd),
			"srcWidth":    srcW,
			"srcHeight":   srcH,
			"outWidth":    outW,
			"outHeight":   outH,
			"nonZeroSamp": nonZero,
			"error":       lastErr,
		})
		if !got {
			os.Exit(2)
		}
		return
	}

	fmt.Fprintf(os.Stderr, "@WGC_READY {\"backend\":%q,\"pixfmt\":%q,\"hwnd\":\"0x%X\",\"width\":%d,\"height\":%d,\"fps\":%d}\n", backend, pixFmt, hwnd, outW, outH, fps)

	// Triple-buffered zero-copy async pipe writer:
	// Capture goroutine grabs & converts into bufs[capIdx] ONLY when window updates (0% CPU on static windows!)
	// Writer goroutine paces exact target FPS to stdout on its own goroutine so pipe I/O never stalls WGC capture!
	var bufs [3][]byte
	for i := 0; i < 3; i++ {
		bufs[i] = make([]byte, frameSize)
		if isNV12 {
			fillNV12Black(bufs[i], outW, outH)
		}
	}
	var swapMu sync.Mutex
	capIdx := 0
	readyIdx := 1
	sendIdx := 2
	hasNewFrame := false
	hasFirstFrame := false
	firstReadyCh := make(chan struct{})
	var firstReadyOnce sync.Once
	pipeClosedCh := make(chan struct{})

	frameInterval := time.Duration(float64(time.Second) / float64(fps))

	go func() {
		defer close(pipeClosedCh)
		<-firstReadyCh
		wTicker := time.NewTicker(frameInterval)
		defer wTicker.Stop()

		// Immediately emit frame 0 so TV gets instant first IDR!
		swapMu.Lock()
		if hasNewFrame {
			sendIdx, readyIdx = readyIdx, sendIdx
			hasNewFrame = false
		}
		curSend := sendIdx
		swapMu.Unlock()
		if _, err := os.Stdout.Write(bufs[curSend]); err != nil {
			return
		}

		for range wTicker.C {
			swapMu.Lock()
			if hasNewFrame {
				sendIdx, readyIdx = readyIdx, sendIdx
				hasNewFrame = false
			}
			curSend = sendIdx
			swapMu.Unlock()
			if _, err := os.Stdout.Write(bufs[curSend]); err != nil {
				return
			}
		}
	}()

	ticker := time.NewTicker(frameInterval)
	defer ticker.Stop()

	firstWaitStart := time.Now()
	wgcErrors := 0
	lastWgcRebuild := time.Time{}
	lastStateCheck := time.Now()
	wasMinimized := false

	for {
		select {
		case <-pipeClosedCh:
			return
		case <-ticker.C:
		}

		// Fast window liveness / minimized check (every 250ms) so closing a window notifies TV immediately!
		if time.Since(lastStateCheck) >= 250*time.Millisecond {
			lastStateCheck = time.Now()
			if ok, _, _ := procIsWindow.Call(hwnd); ok == 0 {
				fmt.Fprintf(os.Stderr, "@WGC_CLOSED {\"hwnd\":\"0x%X\"}\n", hwnd)
				os.Exit(3)
			}
			ic, _, _ := procIsIconic.Call(hwnd)
			isMin := ic != 0
			if isMin != wasMinimized {
				wasMinimized = isMin
				fmt.Fprintf(os.Stderr, "@WGC_STATE {\"minimized\":%v}\n", isMin)
			}
		}

		gotNew := false
		if wgc != nil {
			got, _, _, err := wgc.grabFrame(bufs[capIdx], outW, outH, isNV12)
			if err != nil {
				if got {
					gotNew = true
				}
				wgcErrors++
				if wgcErrors >= 6 {
					// Self-heal WGC session on D3D11 device reset / resize / fullscreen transition before falling back to PrintWindow
					fmt.Fprintf(os.Stderr, "[wgc-capture] WGC runtime errors (%v), rebuilding WGC session...\n", err)
					wgc.Close()
					wgc = nil
					wgcErrors = 0
					lastWgcRebuild = time.Now()
					if rebuilt, rerr := newWgcCapturer(hwnd, *cursorFlag, *hideBorderFlag); rerr == nil {
						wgc = rebuilt
						backend = "wgc"
					} else {
						fmt.Fprintf(os.Stderr, "[wgc-capture] WGC rebuild failed (%v), using PrintWindow temporarily\n", rerr)
						backend = "printwindow"
					}
				}
			} else {
				wgcErrors = 0
				if got {
					gotNew = true
				}
			}
			// If WGC hasn't delivered any frame within 350ms (static/occluded window before first paint),
			// seed initial frame via PrintWindow so TV gets instant video!
			if !hasFirstFrame && !gotNew && time.Since(firstWaitStart) >= 350*time.Millisecond {
				if ok, _, _ := grabPrintWindow(hwnd, bufs[capIdx], outW, outH, isNV12); ok {
					gotNew = true
				}
			}
		} else {
			if ok, _, _ := grabPrintWindow(hwnd, bufs[capIdx], outW, outH, isNV12); ok {
				gotNew = true
			}
			// Periodically retry upgrading back from PrintWindow to zero-flicker GPU WGC (every 5s)
			if !wasMinimized && time.Since(lastWgcRebuild) >= 5*time.Second {
				lastWgcRebuild = time.Now()
				if rebuilt, rerr := newWgcCapturer(hwnd, *cursorFlag, *hideBorderFlag); rerr == nil {
					wgc = rebuilt
					backend = "wgc"
					wgcErrors = 0
					fmt.Fprintf(os.Stderr, "@WGC_READY {\"backend\":%q,\"pixfmt\":%q,\"hwnd\":\"0x%X\",\"width\":%d,\"height\":%d,\"fps\":%d}\n", backend, pixFmt, hwnd, outW, outH, fps)
				}
			}
		}

		if gotNew {
			swapMu.Lock()
			capIdx, readyIdx = readyIdx, capIdx
			hasNewFrame = true
			hasFirstFrame = true
			swapMu.Unlock()
			firstReadyOnce.Do(func() { close(firstReadyCh) })
		} else if !hasFirstFrame && time.Since(firstWaitStart) >= 750*time.Millisecond {
			// Never deadlock stdout writer on a protected/occluded static window: start pacing immediately!
			hasFirstFrame = true
			firstReadyOnce.Do(func() { close(firstReadyCh) })
		}
	}
}
