package main

import (
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

var (
	ole32                      = syscall.NewLazyDLL("ole32.dll")
	mmdevapi                   = syscall.NewLazyDLL("mmdevapi.dll")
	user32                     = syscall.NewLazyDLL("user32.dll")
	dwmapi                     = syscall.NewLazyDLL("dwmapi.dll")
	kernel32                   = syscall.NewLazyDLL("kernel32.dll")
	procCoInitializeEx         = ole32.NewProc("CoInitializeEx")
	procCoCreateInst           = ole32.NewProc("CoCreateInstance")
	procCoTaskMemFree          = ole32.NewProc("CoTaskMemFree")
	procPropVariantClr         = ole32.NewProc("PropVariantClear")
	procActivateAudioIface     = mmdevapi.NewProc("ActivateAudioInterfaceAsync")
	procSetDpiAwarenessCtx     = user32.NewProc("SetProcessDpiAwarenessContext")
	procEnumWindows            = user32.NewProc("EnumWindows")
	procEnumChildWindows       = user32.NewProc("EnumChildWindows")
	procFindWindowExW          = user32.NewProc("FindWindowExW")
	procGetDesktopWindow       = user32.NewProc("GetDesktopWindow")
	procGetAncestor            = user32.NewProc("GetAncestor")
	procMonitorFromWindow      = user32.NewProc("MonitorFromWindow")
	procGetMonitorInfoW        = user32.NewProc("GetMonitorInfoW")
	procIsWindowVisible        = user32.NewProc("IsWindowVisible")
	procIsIconic               = user32.NewProc("IsIconic")
	procGetWindowRect          = user32.NewProc("GetWindowRect")
	procGetWindowThreadProcId  = user32.NewProc("GetWindowThreadProcessId")
	procGetWindowLongW         = user32.NewProc("GetWindowLongW")
	procGetClassNameW          = user32.NewProc("GetClassNameW")
	procDwmGetWindowAttribute  = dwmapi.NewProc("DwmGetWindowAttribute")
	procCreateToolhelp32Snap   = kernel32.NewProc("CreateToolhelp32Snapshot")
	procProcess32FirstW        = kernel32.NewProc("Process32FirstW")
	procProcess32NextW         = kernel32.NewProc("Process32NextW")
	procCloseHandle            = kernel32.NewProc("CloseHandle")
)

type GUID struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]byte
}

type PROPERTYKEY struct {
	Fmtid GUID
	Pid   uint32
}

type PROPVARIANT struct {
	Vt   uint16
	Res1 uint16
	Res2 uint16
	Res3 uint16
	Val  uintptr
	Val2 uintptr
}

type PROPVARIANT_BLOB struct {
	Vt     uint16
	Res1   uint16
	Res2   uint16
	Res3   uint16
	CbSize uint32
	_pad   uint32
	PBlob  uintptr
}

type AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS struct {
	TargetProcessId     uint32
	ProcessLoopbackMode uint32
}

type AUDIOCLIENT_ACTIVATION_PARAMS struct {
	ActivationType  uint32
	ProcessLoopback AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS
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

type WFX_PCM struct {
	WFormatTag      uint16
	NChannels       uint16
	NSamplesPerSec  uint32
	NAvgBytesPerSec uint32
	NBlockAlign     uint16
	WBitsPerSample  uint16
	CbSize          uint16
}

var (
	CLSID_MMDeviceEnumerator = GUID{0xBCDE0395, 0xE52F, 0x467C, [8]byte{0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E}}
	IID_IMMDeviceEnumerator  = GUID{0xA95664D2, 0x9614, 0x4F35, [8]byte{0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6}}
	CLSID_PolicyConfigClient = GUID{0x870AF99C, 0x171D, 0x4F9E, [8]byte{0xAF, 0x0D, 0xE6, 0x3D, 0xF4, 0x0C, 0x2B, 0xC9}}
	IID_IPolicyConfig        = GUID{0xF8679F50, 0x850A, 0x41CF, [8]byte{0x9C, 0x72, 0x43, 0x0F, 0x29, 0x02, 0x90, 0xC8}}
	IID_IAudioClient         = GUID{0x1CB9AD4C, 0xDBFA, 0x4C32, [8]byte{0xB1, 0x78, 0xC2, 0xF5, 0x68, 0xA7, 0x03, 0xB2}}
	IID_IAudioCaptureClient  = GUID{0xC8ADBD64, 0xE71E, 0x48A0, [8]byte{0xA4, 0xDE, 0x18, 0x5C, 0x39, 0x5C, 0xD3, 0x17}}
	IID_IUnknown             = GUID{0x00000000, 0x0000, 0x0000, [8]byte{0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46}}
	IID_IAgileObject         = GUID{0x94EA2B94, 0xE9CC, 0x49E0, [8]byte{0xC0, 0xFF, 0xEE, 0x64, 0xCA, 0x8F, 0x5B, 0x90}}
	IID_ICompletionHandler   = GUID{0x41D949AB, 0x9862, 0x444A, [8]byte{0x80, 0xF6, 0xC2, 0x61, 0x33, 0x4D, 0xA5, 0xEB}}
	SUBTYPE_IEEE_FLOAT       = GUID{0x00000003, 0x0000, 0x0010, [8]byte{0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}}
	PKEY_Device_FriendlyName = PROPERTYKEY{
		Fmtid: GUID{0xA45C254E, 0xDF1C, 0x4EFD, [8]byte{0x80, 0x20, 0x67, 0xD1, 0x46, 0xA8, 0x50, 0xE0}},
		Pid:   14,
	}
)

const (
	CLSCTX_ALL                                 = 0x17
	COINIT_MULTITHREADED                       = 0x0
	eRender                                    = 0
	eConsole                                   = 0
	DEVICE_STATE_ACTIVE                        = 0x00000001
	STGM_READ                                  = 0x00000000
	AUDCLNT_SHAREMODE_SHARED                   = 0
	AUDCLNT_STREAMFLAGS_LOOPBACK               = 0x00020000
	AUDCLNT_BUFFERFLAGS_SILENT                 = 0x2
	AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBK = 1
	PROCESS_LOOPBACK_MODE_INCLUDE_TREE         = 0
	WAVE_FORMAT_PCM                            = 1
	WAVE_FORMAT_IEEE_FLOAT                     = 3
	WAVE_FORMAT_EXTENSIBLE                     = 0xFFFE
	VT_LPWSTR                                  = 31
	VT_BLOB                                    = 65
	DWMWA_CLOAKED                              = 14
	GWL_EXSTYLE                                = ^uintptr(19) // -20
	WS_EX_TOOLWINDOW                           = 0x00000080
	GA_ROOT                                    = 2
	MONITOR_DEFAULTTONULL                      = 0
	AUDCLNT_S_BUFFER_EMPTY                     = 0x08890001
	TH32CS_SNAPPROCESS                         = 0x00000002
)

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

func utf16PtrToString(p uintptr) string {
	if p == 0 {
		return ""
	}
	var chars []uint16
	for i := uintptr(0); i < 512; i++ {
		c := *(*uint16)(unsafe.Pointer(p + i*2))
		if c == 0 {
			break
		}
		chars = append(chars, c)
	}
	return syscall.UTF16ToString(chars)
}

func getDeviceInfo(dev uintptr) (string, string) {
	var idPtr uintptr
	hr, _, _ := syscall.SyscallN(vtable(dev, 5), dev, uintptr(unsafe.Pointer(&idPtr)))
	id := ""
	if hr == 0 && idPtr != 0 {
		id = utf16PtrToString(idPtr)
		procCoTaskMemFree.Call(idPtr)
	}

	name := id
	var store uintptr
	hr, _, _ = syscall.SyscallN(vtable(dev, 4), dev, STGM_READ, uintptr(unsafe.Pointer(&store)))
	if hr == 0 && store != 0 {
		var pv PROPVARIANT
		hr, _, _ = syscall.SyscallN(vtable(store, 5), store, uintptr(unsafe.Pointer(&PKEY_Device_FriendlyName)), uintptr(unsafe.Pointer(&pv)))
		if hr == 0 && pv.Vt == VT_LPWSTR && pv.Val != 0 {
			name = utf16PtrToString(pv.Val)
		}
		procPropVariantClr.Call(uintptr(unsafe.Pointer(&pv)))
		comRelease(store)
	}
	return id, name
}

type AudioDevice struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	IsDefault bool   `json:"isDefault"`
}

func listDevices(enumerator uintptr) ([]AudioDevice, error) {
	var defDev uintptr
	defId := ""
	hr, _, _ := syscall.SyscallN(vtable(enumerator, 4), enumerator, eRender, eConsole, uintptr(unsafe.Pointer(&defDev)))
	if hr == 0 && defDev != 0 {
		defId, _ = getDeviceInfo(defDev)
		comRelease(defDev)
	}

	var coll uintptr
	hr, _, _ = syscall.SyscallN(vtable(enumerator, 3), enumerator, eRender, DEVICE_STATE_ACTIVE, uintptr(unsafe.Pointer(&coll)))
	if hr != 0 || coll == 0 {
		return nil, fmt.Errorf("EnumAudioEndpoints failed: 0x%x", hr)
	}
	defer comRelease(coll)

	var count uint32
	hr, _, _ = syscall.SyscallN(vtable(coll, 3), coll, uintptr(unsafe.Pointer(&count)))
	if hr != 0 {
		return nil, fmt.Errorf("GetCount failed: 0x%x", hr)
	}

	var out []AudioDevice
	for i := uint32(0); i < count; i++ {
		var dev uintptr
		hr, _, _ = syscall.SyscallN(vtable(coll, 4), coll, uintptr(i), uintptr(unsafe.Pointer(&dev)))
		if hr == 0 && dev != 0 {
			id, name := getDeviceInfo(dev)
			out = append(out, AudioDevice{ID: id, Name: name, IsDefault: id == defId})
			comRelease(dev)
		}
	}
	return out, nil
}

func openEndpoint(enumerator uintptr, deviceID string) (uintptr, error) {
	var dev uintptr
	if deviceID == "" || deviceID == "default" {
		hr, _, _ := syscall.SyscallN(vtable(enumerator, 4), enumerator, eRender, eConsole, uintptr(unsafe.Pointer(&dev)))
		if hr != 0 || dev == 0 {
			return 0, fmt.Errorf("GetDefaultAudioEndpoint failed: 0x%x", hr)
		}
		return dev, nil
	}
	pId, _ := syscall.UTF16PtrFromString(deviceID)
	hr, _, _ := syscall.SyscallN(vtable(enumerator, 5), enumerator, uintptr(unsafe.Pointer(pId)), uintptr(unsafe.Pointer(&dev)))
	if hr != 0 || dev == 0 {
		hr, _, _ = syscall.SyscallN(vtable(enumerator, 4), enumerator, eRender, eConsole, uintptr(unsafe.Pointer(&dev)))
		if hr != 0 || dev == 0 {
			return 0, fmt.Errorf("GetDevice failed: 0x%x", hr)
		}
	}
	return dev, nil
}

func clampInt16(v float32) int16 {
	if v > 1.0 {
		v = 1.0
	} else if v < -1.0 {
		v = -1.0
	}
	return int16(math.Round(float64(v) * 32767.0))
}

func setDefaultEndpoint(deviceID string) error {
	var pc uintptr
	hr, _, _ := procCoCreateInst.Call(
		uintptr(unsafe.Pointer(&CLSID_PolicyConfigClient)),
		0,
		CLSCTX_ALL,
		uintptr(unsafe.Pointer(&IID_IPolicyConfig)),
		uintptr(unsafe.Pointer(&pc)),
	)
	if hr != 0 || pc == 0 {
		return fmt.Errorf("CoCreateInstance IPolicyConfig failed: 0x%x", hr)
	}
	defer comRelease(pc)

	pId, _ := syscall.UTF16PtrFromString(deviceID)
	for role := uintptr(0); role <= 2; role++ {
		hr, _, _ = syscall.SyscallN(vtable(pc, 13), pc, uintptr(unsafe.Pointer(pId)), role)
		if hr != 0 {
			return fmt.Errorf("SetDefaultEndpoint role=%d failed: 0x%x", role, hr)
		}
	}
	return nil
}

// =========================================================================
// PER-SCREEN PROCESS LOOPBACK AUDIO (Windows 10 20348+ / Windows 11)
// Captures ONLY apps whose visible windows are located on monitor rect (x,y,w,h)!
// =========================================================================

type completionVtbl struct {
	QueryInterface    uintptr
	AddRef            uintptr
	Release           uintptr
	ActivateCompleted uintptr
}

type completionObj struct {
	vtbl *completionVtbl
	id   uintptr
}

var (
	compOnce   sync.Once
	compVtbl   *completionVtbl
	compMu     sync.Mutex
	compMap    = map[uintptr]chan uintptr{}
	compNextID uintptr = 1
)

func initCompletionVtbl() {
	compOnce.Do(func() {
		compVtbl = &completionVtbl{
			QueryInterface: syscall.NewCallback(func(this, riid, ppv uintptr) uintptr {
				g := *(*GUID)(unsafe.Pointer(riid))
				if g == IID_IUnknown || g == IID_ICompletionHandler || g == IID_IAgileObject {
					*(*uintptr)(unsafe.Pointer(ppv)) = this
					return 0
				}
				*(*uintptr)(unsafe.Pointer(ppv)) = 0
				return 0x80004002
			}),
			AddRef:  syscall.NewCallback(func(this uintptr) uintptr { return 1 }),
			Release: syscall.NewCallback(func(this uintptr) uintptr { return 1 }),
			ActivateCompleted: syscall.NewCallback(func(this, op uintptr) uintptr {
				obj := (*completionObj)(unsafe.Pointer(this))
				compMu.Lock()
				ch := compMap[obj.id]
				compMu.Unlock()
				if ch != nil {
					select {
					case ch <- op:
					default:
					}
				}
				return 0
			}),
		}
	})
}

type pidCapturer struct {
	pid         uint32
	exe         string
	audioClient uintptr
	capClient   uintptr
	fifo        []int16 // interleaved L,R 48kHz PCM samples
	peak        int32
	lastAudioAt time.Time
	missCount   int
}

type pidInfo struct {
	Pid  uint32 `json:"pid"`
	Exe  string `json:"exe"`
	Peak int32  `json:"peak"`
}

func startPidCapturer(pid uint32) (*pidCapturer, error) {
	initCompletionVtbl()

	ch := make(chan uintptr, 1)
	compMu.Lock()
	id := compNextID
	compNextID++
	compMap[id] = ch
	compMu.Unlock()
	defer func() {
		compMu.Lock()
		delete(compMap, id)
		compMu.Unlock()
	}()

	handler := &completionObj{vtbl: compVtbl, id: id}
	params := AUDIOCLIENT_ACTIVATION_PARAMS{
		ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBK,
		ProcessLoopback: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS{
			TargetProcessId:     pid,
			ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_INCLUDE_TREE,
		},
	}
	pv := PROPVARIANT_BLOB{
		Vt:     VT_BLOB,
		CbSize: uint32(unsafe.Sizeof(params)),
		PBlob:  uintptr(unsafe.Pointer(&params)),
	}

	devPath, _ := syscall.UTF16PtrFromString("VAD\\Process_Loopback")
	var asyncOp uintptr
	hr, _, _ := procActivateAudioIface.Call(
		uintptr(unsafe.Pointer(devPath)),
		uintptr(unsafe.Pointer(&IID_IAudioClient)),
		uintptr(unsafe.Pointer(&pv)),
		uintptr(unsafe.Pointer(handler)),
		uintptr(unsafe.Pointer(&asyncOp)),
	)
	if hr != 0 {
		return nil, fmt.Errorf("ActivateAudioInterfaceAsync(pid=%d) failed: 0x%x", pid, hr)
	}
	if asyncOp != 0 {
		defer comRelease(asyncOp)
	}

	var op uintptr
	select {
	case op = <-ch:
	case <-time.After(1500 * time.Millisecond):
		return nil, fmt.Errorf("ActivateAudioInterfaceAsync timeout")
	}

	var actHr int32
	var audioClient uintptr
	r, _, _ := syscall.SyscallN(vtable(op, 3), op, uintptr(unsafe.Pointer(&actHr)), uintptr(unsafe.Pointer(&audioClient)))
	if r != 0 || actHr != 0 || audioClient == 0 {
		return nil, fmt.Errorf("GetActivateResult(pid=%d) failed: r=0x%x actHr=0x%x", pid, r, uint32(actHr))
	}

	wfx := WFX_PCM{
		WFormatTag:      WAVE_FORMAT_PCM,
		NChannels:       2,
		NSamplesPerSec:  48000,
		NAvgBytesPerSec: 48000 * 4,
		NBlockAlign:     4,
		WBitsPerSample:  16,
		CbSize:          0,
	}
	hr, _, _ = syscall.SyscallN(
		vtable(audioClient, 3), audioClient,
		AUDCLNT_SHAREMODE_SHARED,
		AUDCLNT_STREAMFLAGS_LOOPBACK,
		400000, // 40ms
		0,
		uintptr(unsafe.Pointer(&wfx)),
		0,
	)
	if hr != 0 {
		comRelease(audioClient)
		return nil, fmt.Errorf("IAudioClient::Initialize(pid=%d) failed: 0x%x", pid, hr)
	}

	var capClient uintptr
	hr, _, _ = syscall.SyscallN(
		vtable(audioClient, 14), audioClient,
		uintptr(unsafe.Pointer(&IID_IAudioCaptureClient)),
		uintptr(unsafe.Pointer(&capClient)),
	)
	if hr != 0 || capClient == 0 {
		comRelease(audioClient)
		return nil, fmt.Errorf("GetService IAudioCaptureClient(pid=%d) failed: 0x%x", pid, hr)
	}

	hr, _, _ = syscall.SyscallN(vtable(audioClient, 10), audioClient)
	if hr != 0 {
		comRelease(capClient)
		comRelease(audioClient)
		return nil, fmt.Errorf("IAudioClient::Start(pid=%d) failed: 0x%x", pid, hr)
	}

	return &pidCapturer{
		pid:         pid,
		audioClient: audioClient,
		capClient:   capClient,
		fifo:        make([]int16, 0, 4800),
	}, nil
}

func (c *pidCapturer) drainIntoFifo() bool {
	for {
		var pktFrames uint32
		hr, _, _ := syscall.SyscallN(vtable(c.capClient, 5), c.capClient, uintptr(unsafe.Pointer(&pktFrames)))
		if hrFailed(hr) {
			return false
		}
		if pktFrames == 0 {
			return true
		}

		var dataPtr uintptr
		var numFrames uint32
		var flags uint32
		hr, _, _ = syscall.SyscallN(
			vtable(c.capClient, 3), c.capClient,
			uintptr(unsafe.Pointer(&dataPtr)),
			uintptr(unsafe.Pointer(&numFrames)),
			uintptr(unsafe.Pointer(&flags)),
			0, 0,
		)
		if hrFailed(hr) {
			return false
		}
		if uint32(hr) == AUDCLNT_S_BUFFER_EMPTY || numFrames == 0 {
			return true
		}

		samplesCount := int(numFrames) * 2
		if (flags&AUDCLNT_BUFFERFLAGS_SILENT) != 0 || dataPtr == 0 {
			// Append zeros only if fifo is small; otherwise skip pure silence backlog
			if len(c.fifo) < 1920 {
				start := len(c.fifo)
				c.fifo = append(c.fifo, make([]int16, samplesCount)...)
				_ = start
			}
		} else {
			raw := unsafe.Slice((*byte)(unsafe.Pointer(dataPtr)), samplesCount*2)
			for i := 0; i < samplesCount; i++ {
				s := int16(binary.LittleEndian.Uint16(raw[i*2 : i*2+2]))
				av := int32(s)
				if av < 0 {
					av = -av
				}
				if av > c.peak {
					c.peak = av
				}
				if av > 15 {
					c.lastAudioAt = time.Now()
				}
				c.fifo = append(c.fifo, s)
			}
		}
		syscall.SyscallN(vtable(c.capClient, 4), c.capClient, uintptr(numFrames))

		// Cap fifo at ~60ms (5760 stereo samples) to enforce zero-buffer low latency
		if len(c.fifo) > 5760 {
			c.fifo = append(c.fifo[:0], c.fifo[len(c.fifo)-1920:]...)
		}
	}
}

func (c *pidCapturer) stop() {
	if c.audioClient != 0 {
		syscall.SyscallN(vtable(c.audioClient, 11), c.audioClient) // Stop
	}
	comRelease(c.capClient)
	comRelease(c.audioClient)
	c.capClient = 0
	c.audioClient = 0
}

func snapshotParentMap() (map[uint32]uint32, map[uint32]string) {
	parents := make(map[uint32]uint32)
	names := make(map[uint32]string)
	snap, _, _ := procCreateToolhelp32Snap.Call(TH32CS_SNAPPROCESS, 0)
	if snap == 0 || snap == ^uintptr(0) {
		return parents, names
	}
	defer procCloseHandle.Call(snap)

	var pe PROCESSENTRY32W
	pe.Size = uint32(unsafe.Sizeof(pe))
	r, _, _ := procProcess32FirstW.Call(snap, uintptr(unsafe.Pointer(&pe)))
	for r != 0 {
		parents[pe.ProcessID] = pe.ParentProcessID
		names[pe.ProcessID] = strings.ToLower(syscall.UTF16ToString(pe.ExeFile[:]))
		r, _, _ = procProcess32NextW.Call(snap, uintptr(unsafe.Pointer(&pe)))
	}
	return parents, names
}

func getClassName(hwnd uintptr) string {
	var buf [128]uint16
	n, _, _ := procGetClassNameW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf[:n])
}

type scanCtx struct {
	rx, ry, rw, rh int32
	selfPid        uint32
	names          map[uint32]string
	rawPids        map[uint32]bool
	otherPids      map[uint32]bool
	seenHwnd       map[uintptr]bool
	childTarget    map[uint32]bool
}

var (
	enumOnce         sync.Once
	enumWinCb        uintptr
	enumChildCb      uintptr
	enumDeskChildCb  uintptr
	clsAppFrameUTF16 *uint16
	clsCoreWinUTF16  *uint16
	curScan          *scanCtx
)

func isIgnoredAudioExe(exe string) bool {
	switch exe {
	case "explorer.exe", "ffmpeg.exe", "webrtc-engine.exe", "audio-capture.exe",
		"input-agent.exe", "vdd-helper.exe", "nvidia share.exe",
		"textinputhost.exe", "searchhost.exe", "startmenuexperiencehost.exe",
		"shellexperiencehost.exe", "lockapp.exe", "shellhost.exe", "applicationframehost.exe":
		return true
	}
	return false
}

func collectUwpChildPids(ctx *scanCtx, frameHwnd uintptr, hostPid uint32, targetMap map[uint32]bool) {
	added := false
	addIfValid := func(ch uintptr) {
		var cpid uint32
		procGetWindowThreadProcId.Call(ch, uintptr(unsafe.Pointer(&cpid)))
		if cpid != 0 && cpid != hostPid && cpid != ctx.selfPid && !isIgnoredAudioExe(ctx.names[cpid]) {
			targetMap[cpid] = true
			added = true
		}
	}

	// 1. FindWindowExW works even when ApplicationFrameWindow is in Z-order band 8 (fullscreen UWP Media Player / Movies & TV!),
	//    whereas EnumChildWindows(frameHwnd) returns 0 children on band 8 windows in Windows 11!
	var child uintptr
	for guard := 0; guard < 32; guard++ {
		child, _, _ = procFindWindowExW.Call(frameHwnd, child, uintptr(unsafe.Pointer(clsCoreWinUTF16)), 0)
		if child == 0 {
			break
		}
		addIfValid(child)
	}
	if !added {
		child = 0
		for guard := 0; guard < 64; guard++ {
			child, _, _ = procFindWindowExW.Call(frameHwnd, child, 0, 0)
			if child == 0 {
				break
			}
			addIfValid(child)
		}
	}
	// 2. Fallback to EnumChildWindows for nested WinUI/XAML child windows on desktop band
	if !added {
		ctx.childTarget = targetMap
		procEnumChildWindows.Call(frameHwnd, enumChildCb, uintptr(hostPid))
		ctx.childTarget = nil
	}
}

func inspectTopWindow(ctx *scanCtx, hwnd uintptr) {
	if ctx == nil || hwnd == 0 || ctx.seenHwnd[hwnd] {
		return
	}
	ctx.seenHwnd[hwnd] = true

	vis, _, _ := procIsWindowVisible.Call(hwnd)
	if vis == 0 {
		return
	}
	iconic, _, _ := procIsIconic.Call(hwnd)
	if iconic != 0 {
		return
	}
	var cloaked uint32
	procDwmGetWindowAttribute.Call(hwnd, DWMWA_CLOAKED, uintptr(unsafe.Pointer(&cloaked)), unsafe.Sizeof(cloaked))
	if cloaked != 0 {
		return
	}

	var rc RECT
	ok, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rc)))
	if ok == 0 {
		return
	}
	w := rc.Right - rc.Left
	h := rc.Bottom - rc.Top
	if w < 80 || h < 60 {
		return
	}

	// Allow large fullscreen/video overlay windows even when marked WS_EX_TOOLWINDOW
	// (e.g. UWP CoreWindow fullscreen, VLC, PotPlayer, MPC-HC, browser HTML5 fullscreen / PiP)
	exStyle, _, _ := procGetWindowLongW.Call(hwnd, GWL_EXSTYLE)
	if (exStyle&WS_EX_TOOLWINDOW) != 0 && (w < 480 || h < 270) {
		return
	}

	cls := getClassName(hwnd)
	if cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd" || cls == "Shell_SecondaryTrayWnd" ||
		cls == "EdgeUiInputTopWndClass" || cls == "ThumbnailDeviceHelperWnd" {
		return
	}

	var pid uint32
	procGetWindowThreadProcId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if pid == 0 || pid == ctx.selfPid {
		return
	}

	exe := ctx.names[pid]
	isUwpFrame := exe == "applicationframehost.exe" || cls == "ApplicationFrameWindow"
	if !isUwpFrame && isIgnoredAudioExe(exe) {
		return
	}
	// Skip Explorer shell ApplicationFrameWindow placeholders (not real hosted UWP apps)
	if cls == "ApplicationFrameWindow" && exe == "explorer.exe" {
		return
	}

	// Assign window to THIS monitor if its center is inside the rect, it covers >= 60% of the rect,
	// or Windows' MonitorFromWindow directly matches this full monitor rect.
	cx := (rc.Left + rc.Right) / 2
	cy := (rc.Top + rc.Bottom) / 2
	onThisMonitor := cx >= ctx.rx && cx < ctx.rx+ctx.rw && cy >= ctx.ry && cy < ctx.ry+ctx.rh
	if !onThisMonitor {
		ix1 := rc.Left
		if ix1 < ctx.rx {
			ix1 = ctx.rx
		}
		iy1 := rc.Top
		if iy1 < ctx.ry {
			iy1 = ctx.ry
		}
		ix2 := rc.Right
		if ix2 > ctx.rx+ctx.rw {
			ix2 = ctx.rx + ctx.rw
		}
		iy2 := rc.Bottom
		if iy2 > ctx.ry+ctx.rh {
			iy2 = ctx.ry + ctx.rh
		}
		if ix2 > ix1 && iy2 > iy1 {
			interArea := int64(ix2-ix1) * int64(iy2-iy1)
			monArea := int64(ctx.rw) * int64(ctx.rh)
			if monArea > 0 && interArea*100 >= monArea*60 {
				onThisMonitor = true
			}
		}
	}
	if !onThisMonitor && ctx.rw >= 640 && ctx.rh >= 360 {
		hMon, _, _ := procMonitorFromWindow.Call(hwnd, MONITOR_DEFAULTTONULL)
		if hMon != 0 {
			var mi MONITORINFO
			mi.CbSize = uint32(unsafe.Sizeof(mi))
			mOk, _, _ := procGetMonitorInfoW.Call(hMon, uintptr(unsafe.Pointer(&mi)))
			if mOk != 0 &&
				mi.RcMonitor.Left == ctx.rx && mi.RcMonitor.Top == ctx.ry &&
				(mi.RcMonitor.Right-mi.RcMonitor.Left) == ctx.rw &&
				(mi.RcMonitor.Bottom-mi.RcMonitor.Top) == ctx.rh {
				onThisMonitor = true
			}
		}
	}

	targetMap := ctx.otherPids
	if onThisMonitor {
		targetMap = ctx.rawPids
	}

	if isUwpFrame {
		collectUwpChildPids(ctx, hwnd, pid, targetMap)
		return
	}

	targetMap[pid] = true
}

func initEnumCallbacks() {
	enumOnce.Do(func() {
		clsAppFrameUTF16, _ = syscall.UTF16PtrFromString("ApplicationFrameWindow")
		clsCoreWinUTF16, _ = syscall.UTF16PtrFromString("Windows.UI.Core.CoreWindow")

		enumChildCb = syscall.NewCallback(func(childHwnd, lparam uintptr) uintptr {
			ctx := curScan
			if ctx == nil || ctx.childTarget == nil {
				return 0
			}
			var cpid uint32
			procGetWindowThreadProcId.Call(childHwnd, uintptr(unsafe.Pointer(&cpid)))
			parentPid := uint32(lparam)
			if cpid != 0 && cpid != parentPid && cpid != ctx.selfPid && !isIgnoredAudioExe(ctx.names[cpid]) {
				ctx.childTarget[cpid] = true
			}
			return 1
		})

		enumWinCb = syscall.NewCallback(func(hwnd, lparam uintptr) uintptr {
			ctx := curScan
			if ctx == nil {
				return 0
			}
			inspectTopWindow(ctx, hwnd)
			return 1
		})

		enumDeskChildCb = syscall.NewCallback(func(childHwnd, lparam uintptr) uintptr {
			ctx := curScan
			if ctx == nil {
				return 0
			}
			root, _, _ := procGetAncestor.Call(childHwnd, GA_ROOT)
			if root != 0 && !ctx.seenHwnd[root] {
				inspectTopWindow(ctx, root)
			}
			return 1
		})
	})
}

func scanPidsForRect(rx, ry, rw, rh int32) ([]pidInfo, map[uint32]bool, map[uint32]string) {
	initEnumCallbacks()
	parents, names := snapshotParentMap()
	curScan = &scanCtx{
		rx:        rx,
		ry:        ry,
		rw:        rw,
		rh:        rh,
		selfPid:   uint32(os.Getpid()),
		names:     names,
		rawPids:   make(map[uint32]bool),
		otherPids: make(map[uint32]bool),
		seenHwnd:  make(map[uintptr]bool, 128),
	}
	// Pass 1: Standard desktop band (ZBID_DESKTOP) top-level windows
	procEnumWindows.Call(enumWinCb, 0)

	// Pass 2: Immersive Z-order band windows (e.g. band=8 fullscreen Windows 11 Media Player / Movies & TV!)
	// Windows 11 EnumWindows() silently skips band>1 windows, while FindWindowExW finds them across all bands.
	var cur uintptr
	for guard := 0; guard < 64; guard++ {
		cur, _, _ = procFindWindowExW.Call(0, cur, uintptr(unsafe.Pointer(clsAppFrameUTF16)), 0)
		if cur == 0 {
			break
		}
		inspectTopWindow(curScan, cur)
	}
	cur = 0
	for guard := 0; guard < 64; guard++ {
		cur, _, _ = procFindWindowExW.Call(0, cur, uintptr(unsafe.Pointer(clsCoreWinUTF16)), 0)
		if cur == 0 {
			break
		}
		inspectTopWindow(curScan, cur)
	}

	// Pass 3: Catch any other non-UWP fullscreen class promoted above ZBID_DESKTOP via desktop child roots
	if desk, _, _ := procGetDesktopWindow.Call(); desk != 0 {
		procEnumChildWindows.Call(desk, enumDeskChildCb, 0)
	}

	rawPids := curScan.rawPids
	otherPids := curScan.otherPids
	curScan = nil

	// Deduplicate descendants so INCLUDE_TARGET_PROCESS_TREE never double-captures the same audio
	var finalPids []pidInfo
	for pid := range rawPids {
		hasAncestor := false
		cur := parents[pid]
		for depth := 0; depth < 12 && cur != 0; depth++ {
			if cur == pid {
				break
			}
			if rawPids[cur] {
				hasAncestor = true
				break
			}
			cur = parents[cur]
		}
		if !hasAncestor {
			finalPids = append(finalPids, pidInfo{Pid: pid, Exe: names[pid]})
		}
	}
	return finalPids, otherPids, names
}

func findPidsOnRect(rx, ry, rw, rh int32) []pidInfo {
	pids, _, _ := scanPidsForRect(rx, ry, rw, rh)
	return pids
}

func runScreenProcessLoopback(rx, ry, rw, rh int32) {
	// Per-Monitor DPI Aware V2 so GetWindowRect matches physical display coordinates exactly
	procSetDpiAwarenessCtx.Call(^uintptr(3)) // -4 = DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2

	rectLabel := fmt.Sprintf("%d,%d,%d,%d", rx, ry, rw, rh)
	capturers := make(map[uint32]*pidCapturer)
	defer func() {
		for _, c := range capturers {
			c.stop()
		}
	}()

	emitState := func() {
		apps := make([]pidInfo, 0, len(capturers))
		for _, c := range capturers {
			apps = append(apps, pidInfo{Pid: c.pid, Exe: c.exe, Peak: c.peak})
			c.peak = 0
		}
		payload, _ := json.Marshal(struct {
			Rect string    `json:"rect"`
			Apps []pidInfo `json:"apps"`
		}{Rect: rectLabel, Apps: apps})
		fmt.Fprintf(os.Stderr, "@AUDIO_STATE %s\n", payload)
	}

	syncPids := func() bool {
		wantedList, otherPids, aliveNames := scanPidsForRect(rx, ry, rw, rh)
		wanted := make(map[uint32]string, len(wantedList))
		for _, info := range wantedList {
			wanted[info.Pid] = info.Exe
		}
		changed := false
		now := time.Now()
		// Stop capturers only when the process exited, moved visibly to ANOTHER monitor,
		// or disappeared without producing audio past the fullscreen-transition grace period.
		for pid, c := range capturers {
			if _, ok := wanted[pid]; ok {
				c.missCount = 0
				continue
			}
			_, stillAlive := aliveNames[pid]
			movedToOther := otherPids[pid]
			if !stillAlive {
				c.stop()
				delete(capturers, pid)
				changed = true
				continue
			}
			if movedToOther {
				// Require 2 consecutive scans (~900ms) before dropping a multi-window process
				// so momentary 1-frame fullscreen transitions never cut audio.
				c.missCount++
				if c.missCount >= 2 {
					c.stop()
					delete(capturers, pid)
					changed = true
				}
				continue
			}
			// Still alive and NOT on any other monitor (e.g. video fullscreen transition / UWP fullscreen / exclusive DirectX)
			if !c.lastAudioAt.IsZero() && now.Sub(c.lastAudioAt) < 4*time.Second {
				c.missCount = 0
				continue
			}
			c.missCount++
			if c.missCount >= 6 {
				c.stop()
				delete(capturers, pid)
				changed = true
			}
		}
		// Start capturers for newly appearing windows on this monitor
		for pid, exe := range wanted {
			if _, exists := capturers[pid]; !exists {
				if c, err := startPidCapturer(pid); err == nil {
					c.exe = exe
					capturers[pid] = c
					changed = true
				}
			}
		}
		return changed
	}

	syncPids()
	emitState()

	const framesPerTick = 480              // 10ms @ 48kHz
	const samplesPerTick = framesPerTick * 2 // 960 stereo int16 samples
	mix := make([]int32, samplesPerTick)
	outBytes := make([]byte, samplesPerTick*2)

	audioTicker := time.NewTicker(10 * time.Millisecond)
	defer audioTicker.Stop()
	scanTicker := time.NewTicker(450 * time.Millisecond)
	defer scanTicker.Stop()
	reportTicker := time.NewTicker(1200 * time.Millisecond)
	defer reportTicker.Stop()

	for {
		select {
		case <-scanTicker.C:
			if syncPids() {
				emitState()
			}
		case <-reportTicker.C:
			emitState()
		case <-audioTicker.C:
			clear(mix)
			for pid, c := range capturers {
				if !c.drainIntoFifo() {
					c.stop()
					delete(capturers, pid)
					continue
				}
				avail := len(c.fifo)
				if avail == 0 {
					continue
				}
				take := samplesPerTick
				if avail < take {
					take = avail
				}
				for i := 0; i < take; i++ {
					mix[i] += int32(c.fifo[i])
				}
				if take == avail {
					c.fifo = c.fifo[:0]
				} else {
					c.fifo = append(c.fifo[:0], c.fifo[take:]...)
				}
			}

			for i := 0; i < samplesPerTick; i++ {
				v := mix[i]
				if v > 32767 {
					v = 32767
				} else if v < -32768 {
					v = -32768
				}
				binary.LittleEndian.PutUint16(outBytes[i*2:i*2+2], uint16(int16(v)))
			}
			if _, err := os.Stdout.Write(outBytes); err != nil {
				return
			}
		}
	}
}

func parseRect(spec string) (int32, int32, int32, int32, error) {
	parts := strings.Split(spec, ",")
	if len(parts) != 4 {
		return 0, 0, 0, 0, fmt.Errorf("invalid rect %q (expected x,y,w,h)", spec)
	}
	vals := make([]int32, 4)
	for i, p := range parts {
		n, err := strconv.Atoi(strings.TrimSpace(p))
		if err != nil {
			return 0, 0, 0, 0, err
		}
		vals[i] = int32(n)
	}
	if vals[2] <= 0 || vals[3] <= 0 {
		return 0, 0, 0, 0, fmt.Errorf("rect width/height must be > 0")
	}
	return vals[0], vals[1], vals[2], vals[3], nil
}

func main() {
	listFlag := flag.Bool("list", false, "List active playback audio endpoints as JSON")
	deviceFlag := flag.String("device", "default", "Playback device ID or 'default'")
	setDefaultFlag := flag.String("set-default", "", "Switch Windows default playback device to this ID")
	rectFlag := flag.String("rect", "", "Capture audio ONLY from apps on monitor rect x,y,w,h (Windows 11 Process Loopback)")
	probeRectFlag := flag.String("probe-rect", "", "Print JSON list of PIDs currently on monitor rect x,y,w,h and exit")
	flag.Parse()

	procCoInitializeEx.Call(0, COINIT_MULTITHREADED)

	if *probeRectFlag != "" {
		procSetDpiAwarenessCtx.Call(^uintptr(3))
		rx, ry, rw, rh, err := parseRect(*probeRectFlag)
		if err != nil {
			fmt.Fprintf(os.Stderr, "%v\n", err)
			os.Exit(1)
		}
		pids := findPidsOnRect(rx, ry, rw, rh)
		if pids == nil {
			pids = []pidInfo{}
		}
		_ = json.NewEncoder(os.Stdout).Encode(pids)
		return
	}

	if *setDefaultFlag != "" {
		if err := setDefaultEndpoint(*setDefaultFlag); err != nil {
			fmt.Printf(`{"ok":false,"error":%q}`+"\n", err.Error())
			os.Exit(1)
		}
		fmt.Println(`{"ok":true}`)
		return
	}

	if *rectFlag != "" {
		rx, ry, rw, rh, err := parseRect(*rectFlag)
		if err != nil {
			fmt.Fprintf(os.Stderr, "%v\n", err)
			os.Exit(1)
		}
		runScreenProcessLoopback(rx, ry, rw, rh)
		return
	}

	var enumerator uintptr
	hr, _, _ := procCoCreateInst.Call(
		uintptr(unsafe.Pointer(&CLSID_MMDeviceEnumerator)),
		0,
		CLSCTX_ALL,
		uintptr(unsafe.Pointer(&IID_IMMDeviceEnumerator)),
		uintptr(unsafe.Pointer(&enumerator)),
	)
	if hr != 0 || enumerator == 0 {
		fmt.Fprintf(os.Stderr, "CoCreateInstance MMDeviceEnumerator failed: 0x%x\n", hr)
		os.Exit(1)
	}
	defer comRelease(enumerator)

	if *listFlag {
		devs, err := listDevices(enumerator)
		if err != nil {
			fmt.Fprintf(os.Stderr, "%v\n", err)
			os.Exit(1)
		}
		if devs == nil {
			devs = []AudioDevice{}
		}
		enc := json.NewEncoder(os.Stdout)
		_ = enc.Encode(devs)
		return
	}

	dev, err := openEndpoint(enumerator, *deviceFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%v\n", err)
		os.Exit(1)
	}
	defer comRelease(dev)

	var audioClient uintptr
	hr, _, _ = syscall.SyscallN(
		vtable(dev, 3), dev,
		uintptr(unsafe.Pointer(&IID_IAudioClient)),
		CLSCTX_ALL,
		0,
		uintptr(unsafe.Pointer(&audioClient)),
	)
	if hr != 0 || audioClient == 0 {
		fmt.Fprintf(os.Stderr, "Activate IAudioClient failed: 0x%x\n", hr)
		os.Exit(1)
	}
	defer comRelease(audioClient)

	var pwfx uintptr
	hr, _, _ = syscall.SyscallN(vtable(audioClient, 8), audioClient, uintptr(unsafe.Pointer(&pwfx)))
	if hr != 0 || pwfx == 0 {
		fmt.Fprintf(os.Stderr, "GetMixFormat failed: 0x%x\n", hr)
		os.Exit(1)
	}
	defer procCoTaskMemFree.Call(pwfx)

	hdr := unsafe.Slice((*byte)(unsafe.Pointer(pwfx)), 40)
	formatTag := binary.LittleEndian.Uint16(hdr[0:2])
	srcCh := int(binary.LittleEndian.Uint16(hdr[2:4]))
	srcRate := int(binary.LittleEndian.Uint32(hdr[4:8]))
	srcBlock := int(binary.LittleEndian.Uint16(hdr[12:14]))
	srcBits := int(binary.LittleEndian.Uint16(hdr[14:16]))
	cbSize := binary.LittleEndian.Uint16(hdr[16:18])

	isFloat := formatTag == WAVE_FORMAT_IEEE_FLOAT
	if formatTag == WAVE_FORMAT_EXTENSIBLE && cbSize >= 22 {
		subGuid := GUID{
			Data1: binary.LittleEndian.Uint32(hdr[24:28]),
			Data2: binary.LittleEndian.Uint16(hdr[28:30]),
			Data3: binary.LittleEndian.Uint16(hdr[30:32]),
		}
		copy(subGuid.Data4[:], hdr[32:40])
		isFloat = subGuid == SUBTYPE_IEEE_FLOAT
	}

	const hnsBufDuration uintptr = 400000 // 40ms
	hr, _, _ = syscall.SyscallN(
		vtable(audioClient, 3), audioClient,
		AUDCLNT_SHAREMODE_SHARED,
		AUDCLNT_STREAMFLAGS_LOOPBACK,
		hnsBufDuration,
		0,
		pwfx,
		0,
	)
	if hr != 0 {
		fmt.Fprintf(os.Stderr, "IAudioClient::Initialize failed: 0x%x\n", hr)
		os.Exit(1)
	}

	var capClient uintptr
	hr, _, _ = syscall.SyscallN(
		vtable(audioClient, 14), audioClient,
		uintptr(unsafe.Pointer(&IID_IAudioCaptureClient)),
		uintptr(unsafe.Pointer(&capClient)),
	)
	if hr != 0 || capClient == 0 {
		fmt.Fprintf(os.Stderr, "GetService IAudioCaptureClient failed: 0x%x\n", hr)
		os.Exit(1)
	}
	defer comRelease(capClient)

	hr, _, _ = syscall.SyscallN(vtable(audioClient, 10), audioClient)
	if hr != 0 {
		fmt.Fprintf(os.Stderr, "IAudioClient::Start failed: 0x%x\n", hr)
		os.Exit(1)
	}

	const dstRate = 48000
	const silence10msBytes = (dstRate / 100) * 2 * 2
	silenceBuf := make([]byte, silence10msBytes)
	outBuf := make([]byte, 0, 16384)
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	lastAudioAt := time.Now()

	for range ticker.C {
		wroteAny := false
		for {
			var pktFrames uint32
			hr, _, _ = syscall.SyscallN(vtable(capClient, 5), capClient, uintptr(unsafe.Pointer(&pktFrames)))
			if hr != 0 || pktFrames == 0 {
				break
			}

			var dataPtr uintptr
			var numFrames uint32
			var flags uint32
			hr, _, _ = syscall.SyscallN(
				vtable(capClient, 3), capClient,
				uintptr(unsafe.Pointer(&dataPtr)),
				uintptr(unsafe.Pointer(&numFrames)),
				uintptr(unsafe.Pointer(&flags)),
				0, 0,
			)
			if hr != 0 || numFrames == 0 {
				break
			}

			wroteAny = true
			lastAudioAt = time.Now()
			outFrames := int(numFrames)
			if srcRate != dstRate && srcRate > 0 {
				outFrames = int(math.Round(float64(numFrames) * float64(dstRate) / float64(srcRate)))
			}
			needBytes := outFrames * 4
			if cap(outBuf) < needBytes {
				outBuf = make([]byte, needBytes)
			} else {
				outBuf = outBuf[:needBytes]
			}

			if (flags&AUDCLNT_BUFFERFLAGS_SILENT) != 0 || dataPtr == 0 {
				clear(outBuf)
			} else {
				rawLen := int(numFrames) * srcBlock
				raw := unsafe.Slice((*byte)(unsafe.Pointer(dataPtr)), rawLen)
				bytesPerSample := srcBits / 8

				for i := 0; i < outFrames; i++ {
					srcIdx := i
					if srcRate != dstRate && outFrames > 0 {
						srcIdx = (i * int(numFrames)) / outFrames
						if srcIdx >= int(numFrames) {
							srcIdx = int(numFrames) - 1
						}
					}
					off := srcIdx * srcBlock
					var l, r int16
					if isFloat && srcBits == 32 && off+4 <= rawLen {
						lf := math.Float32frombits(binary.LittleEndian.Uint32(raw[off : off+4]))
						rf := lf
						if srcCh >= 2 && off+8 <= rawLen {
							rf = math.Float32frombits(binary.LittleEndian.Uint32(raw[off+4 : off+8]))
						}
						l = clampInt16(lf)
						r = clampInt16(rf)
					} else if !isFloat && srcBits == 32 && off+4 <= rawLen {
						l = int16(int32(binary.LittleEndian.Uint32(raw[off:off+4])) >> 16)
						r = l
						if srcCh >= 2 && off+8 <= rawLen {
							r = int16(int32(binary.LittleEndian.Uint32(raw[off+4:off+8])) >> 16)
						}
					} else if !isFloat && srcBits == 24 && off+3 <= rawLen {
						l = int16(uint16(raw[off+1]) | (uint16(raw[off+2]) << 8))
						r = l
						if srcCh >= 2 && off+6 <= rawLen {
							r = int16(uint16(raw[off+4]) | (uint16(raw[off+5]) << 8))
						}
					} else if srcBits == 16 && off+2 <= rawLen {
						l = int16(binary.LittleEndian.Uint16(raw[off : off+2]))
						r = l
						if srcCh >= 2 && off+4 <= rawLen {
							r = int16(binary.LittleEndian.Uint16(raw[off+2 : off+4]))
						}
					} else if bytesPerSample >= 4 && off+4 <= rawLen {
						lf := math.Float32frombits(binary.LittleEndian.Uint32(raw[off : off+4]))
						rf := lf
						if srcCh >= 2 && off+bytesPerSample+4 <= rawLen {
							rf = math.Float32frombits(binary.LittleEndian.Uint32(raw[off+bytesPerSample : off+bytesPerSample+4]))
						}
						l = clampInt16(lf)
						r = clampInt16(rf)
					}
					binary.LittleEndian.PutUint16(outBuf[i*4:i*4+2], uint16(l))
					binary.LittleEndian.PutUint16(outBuf[i*4+2:i*4+4], uint16(r))
				}
			}

			syscall.SyscallN(vtable(capClient, 4), capClient, uintptr(numFrames))
			if _, err := os.Stdout.Write(outBuf); err != nil {
				return
			}
		}

		if !wroteAny && time.Since(lastAudioAt) >= 25*time.Millisecond {
			if _, err := os.Stdout.Write(silenceBuf); err != nil {
				return
			}
		}
	}
}
