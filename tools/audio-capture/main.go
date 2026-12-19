package main

import (
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

var (
	ole32                     = syscall.NewLazyDLL("ole32.dll")
	mmdevapi                  = syscall.NewLazyDLL("mmdevapi.dll")
	user32                    = syscall.NewLazyDLL("user32.dll")
	dwmapi                    = syscall.NewLazyDLL("dwmapi.dll")
	kernel32                  = syscall.NewLazyDLL("kernel32.dll")
	winmm                     = syscall.NewLazyDLL("winmm.dll")
	procCoInitializeEx        = ole32.NewProc("CoInitializeEx")
	procCoUninitialize        = ole32.NewProc("CoUninitialize")
	procCoCreateInst          = ole32.NewProc("CoCreateInstance")
	procCoTaskMemFree         = ole32.NewProc("CoTaskMemFree")
	procPropVariantClr        = ole32.NewProc("PropVariantClear")
	procActivateAudioIface    = mmdevapi.NewProc("ActivateAudioInterfaceAsync")
	procSetDpiAwarenessCtx    = user32.NewProc("SetProcessDpiAwarenessContext")
	procEnumWindows           = user32.NewProc("EnumWindows")
	procEnumChildWindows      = user32.NewProc("EnumChildWindows")
	procFindWindowExW         = user32.NewProc("FindWindowExW")
	procGetDesktopWindow      = user32.NewProc("GetDesktopWindow")
	procGetAncestor           = user32.NewProc("GetAncestor")
	procMonitorFromWindow     = user32.NewProc("MonitorFromWindow")
	procGetMonitorInfoW       = user32.NewProc("GetMonitorInfoW")
	procIsWindow              = user32.NewProc("IsWindow")
	procIsWindowVisible       = user32.NewProc("IsWindowVisible")
	procIsIconic              = user32.NewProc("IsIconic")
	procGetWindowRect         = user32.NewProc("GetWindowRect")
	procGetWindowThreadProcId = user32.NewProc("GetWindowThreadProcessId")
	procGetWindowLongW        = user32.NewProc("GetWindowLongW")
	procGetClassNameW         = user32.NewProc("GetClassNameW")
	procDwmGetWindowAttribute = dwmapi.NewProc("DwmGetWindowAttribute")
	procCreateToolhelp32Snap  = kernel32.NewProc("CreateToolhelp32Snapshot")
	procProcess32FirstW       = kernel32.NewProc("Process32FirstW")
	procProcess32NextW        = kernel32.NewProc("Process32NextW")
	procCloseHandle           = kernel32.NewProc("CloseHandle")
	procGetProcessHeap        = kernel32.NewProc("GetProcessHeap")
	procHeapAlloc             = kernel32.NewProc("HeapAlloc")
	procHeapFree              = kernel32.NewProc("HeapFree")
	procTimeBeginPeriod       = winmm.NewProc("timeBeginPeriod")
	procTimeEndPeriod         = winmm.NewProc("timeEndPeriod")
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
	pId, err := syscall.UTF16PtrFromString(deviceID)
	if err != nil {
		return 0, fmt.Errorf("invalid device ID: %w", err)
	}
	hr, _, _ := syscall.SyscallN(vtable(enumerator, 5), enumerator, uintptr(unsafe.Pointer(pId)), uintptr(unsafe.Pointer(&dev)))
	if hrFailed(hr) || dev == 0 {
		hr, _, _ = syscall.SyscallN(vtable(enumerator, 4), enumerator, eRender, eConsole, uintptr(unsafe.Pointer(&dev)))
		if hrFailed(hr) || dev == 0 {
			return 0, fmt.Errorf("GetDevice failed: 0x%x", hr)
		}
	}
	return dev, nil
}

func clampInt16(v float32) int16 {
	if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
		return 0
	}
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
	if hrFailed(hr) || pc == 0 {
		return fmt.Errorf("CoCreateInstance IPolicyConfig failed: 0x%x", hr)
	}
	defer comRelease(pc)

	pId, err := syscall.UTF16PtrFromString(deviceID)
	if err != nil {
		return fmt.Errorf("invalid device ID: %w", err)
	}
	for role := uintptr(0); role <= 2; role++ {
		hr, _, _ = syscall.SyscallN(vtable(pc, 13), pc, uintptr(unsafe.Pointer(pId)), role)
		if hrFailed(hr) {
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

// Allocated on the Win32 process heap (non-GC memory) with an atomic COM refcount so
// async COM worker threads can NEVER encounter a Go GC use-after-free crash!
type completionObj struct {
	vtbl *completionVtbl
	id   uintptr
	refs int32
	_pad int32
}

var (
	compOnce   sync.Once
	compVtbl   *completionVtbl
	compMu     sync.Mutex
	compMap            = map[uintptr]chan uintptr{}
	compNextID uintptr = 1
)

func comAddRef(obj uintptr) {
	if obj != 0 {
		syscall.SyscallN(vtable(obj, 1), obj)
	}
}

func allocCompletionObj(id uintptr) *completionObj {
	heap, _, _ := procGetProcessHeap.Call()
	const heapZeroMemory = 0x00000008
	ptr, _, _ := procHeapAlloc.Call(heap, heapZeroMemory, unsafe.Sizeof(completionObj{}))
	if ptr == 0 {
		return nil
	}
	obj := (*completionObj)(unsafe.Pointer(ptr))
	obj.vtbl = compVtbl
	obj.id = id
	obj.refs = 1
	return obj
}

func releaseCompletionObj(ptr uintptr) uintptr {
	obj := (*completionObj)(unsafe.Pointer(ptr))
	next := atomic.AddInt32(&obj.refs, -1)
	if next <= 0 {
		heap, _, _ := procGetProcessHeap.Call()
		procHeapFree.Call(heap, 0, ptr)
		return 0
	}
	return uintptr(next)
}

func initCompletionVtbl() {
	compOnce.Do(func() {
		compVtbl = &completionVtbl{
			QueryInterface: syscall.NewCallback(func(this, riid, ppv uintptr) uintptr {
				g := *(*GUID)(unsafe.Pointer(riid))
				if g == IID_IUnknown || g == IID_ICompletionHandler || g == IID_IAgileObject {
					obj := (*completionObj)(unsafe.Pointer(this))
					atomic.AddInt32(&obj.refs, 1)
					*(*uintptr)(unsafe.Pointer(ppv)) = this
					return 0
				}
				*(*uintptr)(unsafe.Pointer(ppv)) = 0
				return 0x80004002
			}),
			AddRef: syscall.NewCallback(func(this uintptr) uintptr {
				obj := (*completionObj)(unsafe.Pointer(this))
				return uintptr(atomic.AddInt32(&obj.refs, 1))
			}),
			Release: syscall.NewCallback(func(this uintptr) uintptr {
				return releaseCompletionObj(this)
			}),
			ActivateCompleted: syscall.NewCallback(func(this, op uintptr) uintptr {
				obj := (*completionObj)(unsafe.Pointer(this))
				compMu.Lock()
				ch := compMap[obj.id]
				compMu.Unlock()
				if ch != nil && op != 0 {
					comAddRef(op)
					select {
					case ch <- op:
					default:
						comRelease(op)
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
		// Drain any late op sent right as we timed out so we don't leak its COM ref
		select {
		case leaked := <-ch:
			comRelease(leaked)
		default:
		}
	}()

	handler := allocCompletionObj(id)
	if handler == nil {
		return nil, fmt.Errorf("HeapAlloc completionObj failed")
	}
	handlerPtr := uintptr(unsafe.Pointer(handler))
	defer releaseCompletionObj(handlerPtr)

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

	devPath, err := syscall.UTF16PtrFromString("VAD\\Process_Loopback")
	if err != nil {
		return nil, err
	}
	var asyncOp uintptr
	hr, _, _ := procActivateAudioIface.Call(
		uintptr(unsafe.Pointer(devPath)),
		uintptr(unsafe.Pointer(&IID_IAudioClient)),
		uintptr(unsafe.Pointer(&pv)),
		handlerPtr,
		uintptr(unsafe.Pointer(&asyncOp)),
	)
	runtime.KeepAlive(&params)
	runtime.KeepAlive(&pv)
	runtime.KeepAlive(devPath)
	if hrFailed(hr) {
		return nil, fmt.Errorf("ActivateAudioInterfaceAsync(pid=%d) failed: 0x%x", pid, hr)
	}
	if asyncOp != 0 {
		defer comRelease(asyncOp)
	}

	var op uintptr
	select {
	case op = <-ch:
		defer comRelease(op)
	case <-time.After(1500 * time.Millisecond):
		return nil, fmt.Errorf("ActivateAudioInterfaceAsync timeout")
	}

	var actHr int32
	var audioClient uintptr
	r, _, _ := syscall.SyscallN(vtable(op, 3), op, uintptr(unsafe.Pointer(&actHr)), uintptr(unsafe.Pointer(&audioClient)))
	if hrFailed(r) || actHr < 0 || audioClient == 0 {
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
	if hrFailed(hr) {
		comRelease(audioClient)
		return nil, fmt.Errorf("IAudioClient::Initialize(pid=%d) failed: 0x%x", pid, hr)
	}

	var capClient uintptr
	hr, _, _ = syscall.SyscallN(
		vtable(audioClient, 14), audioClient,
		uintptr(unsafe.Pointer(&IID_IAudioCaptureClient)),
		uintptr(unsafe.Pointer(&capClient)),
	)
	if hrFailed(hr) || capClient == 0 {
		comRelease(audioClient)
		return nil, fmt.Errorf("GetService IAudioCaptureClient(pid=%d) failed: 0x%x", pid, hr)
	}

	hr, _, _ = syscall.SyscallN(vtable(audioClient, 10), audioClient)
	if hrFailed(hr) {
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
			if numFrames == 0 && uint32(hr) == 0 {
				syscall.SyscallN(vtable(c.capClient, 4), c.capClient, 0)
			}
			return true
		}

		samplesCount := int(numFrames) * 2
		if (flags&AUDCLNT_BUFFERFLAGS_SILENT) != 0 || dataPtr == 0 {
			// Zero-extend fifo in place without allocating a temporary slice
			if len(c.fifo) < 1920 {
				oldLen := len(c.fifo)
				need := oldLen + samplesCount
				if cap(c.fifo) < need {
					next := make([]int16, need, need+1920)
					copy(next, c.fifo)
					c.fifo = next
				} else {
					c.fifo = c.fifo[:need]
					clear(c.fifo[oldLen:need])
				}
			}
		} else {
			raw := unsafe.Slice((*byte)(unsafe.Pointer(dataPtr)), samplesCount*2)
			hasSignal := false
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
					hasSignal = true
				}
				c.fifo = append(c.fifo, s)
			}
			// Call time.Now() ONCE per packet instead of 96,000 times/sec per active process!
			if hasSignal {
				c.lastAudioAt = time.Now()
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
	scanMu           sync.Mutex // Protects curScan across EnumWindows callbacks (R3-37)
	curScan          *scanCtx
	procGetWinBand   = syscall.NewLazyDLL("user32.dll").NewProc("GetWindowBand")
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
		// Allow Windows 11 band=8 background fullscreen UWP apps (e.g. Media Player / Movies & TV, R3-30)
		var band uint32
		if procGetWinBand.Find() == nil {
			procGetWinBand.Call(hwnd, uintptr(unsafe.Pointer(&band)))
		}
		cls := getClassName(hwnd)
		isBgFullscreenUwp := band == 8 && (cls == "ApplicationFrameWindow" || cls == "Windows.UI.Core.CoreWindow")
		if !isBgFullscreenUwp {
			return
		}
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
	scanMu.Lock()
	defer func() {
		curScan = nil
		scanMu.Unlock()
	}()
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

	// Pass 1 + Pass 2 already cover desktop windows and immersive UWP bands without walking every child HWND on the desktop!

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
	// Enable 1ms Windows multimedia timer resolution so 10ms audio ticks don't drift at 15.625ms!
	procTimeBeginPeriod.Call(1)
	defer procTimeEndPeriod.Call(1)

	// Per-Monitor DPI Aware V2 so GetWindowRect matches physical display coordinates exactly
	procSetDpiAwarenessCtx.Call(^uintptr(3)) // -4 = DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2

	rectLabel := fmt.Sprintf("%d,%d,%d,%d", rx, ry, rw, rh)
	var capMu sync.Mutex
	capturers := make(map[uint32]*pidCapturer)
	failedUntil := make(map[uint32]time.Time)
	stopBg := make(chan struct{})
	defer close(stopBg)
	defer func() {
		capMu.Lock()
		for _, c := range capturers {
			c.stop()
		}
		capMu.Unlock()
	}()

	emitState := func() {
		capMu.Lock()
		apps := make([]pidInfo, 0, len(capturers))
		for _, c := range capturers {
			apps = append(apps, pidInfo{Pid: c.pid, Exe: c.exe, Peak: c.peak})
			c.peak = 0
		}
		capMu.Unlock()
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
		var toStart []pidInfo

		capMu.Lock()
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
				// Window is visibly on another monitor now: release immediately so audio never duplicates across screens!
				c.stop()
				delete(capturers, pid)
				changed = true
				continue
			}
			// Bounded grace window (~3.6s across 3 x 1200ms scans) covers brief alt-tab / UWP fullscreen transitions,
			// but NEVER stays permanently stuck on the old monitor just because audio is still playing!
			c.missCount++
			if c.missCount >= 3 {
				c.stop()
				delete(capturers, pid)
				changed = true
			}
		}
		for pid, exe := range wanted {
			if _, exists := capturers[pid]; !exists {
				if until, ok := failedUntil[pid]; ok && now.Before(until) {
					continue
				}
				toStart = append(toStart, pidInfo{Pid: pid, Exe: exe})
			}
		}
		capMu.Unlock()

		// Activate new PID capturers OUTSIDE capMu and on the background scanner goroutine so audio never stalls!
		for _, info := range toStart {
			if c, err := startPidCapturer(info.Pid); err == nil {
				c.exe = info.Exe
				capMu.Lock()
				if _, exists := capturers[info.Pid]; !exists {
					capturers[info.Pid] = c
					changed = true
				} else {
					c.stop()
				}
				delete(failedUntil, info.Pid)
				capMu.Unlock()
			} else {
				// Back off 6s for uncapturable/protected PIDs so they never cause repeated 1.5s stalls
				failedUntil[info.Pid] = time.Now().Add(6 * time.Second)
			}
		}
		return changed
	}

	// Run initial scan + periodic scan/report on a dedicated background COM-initialized OS thread
	go func() {
		runtime.LockOSThread()
		procCoInitializeEx.Call(0, COINIT_MULTITHREADED)
		defer procCoUninitialize.Call()

		syncPids()
		emitState()
		// 1200ms scan interval cuts Win32 snapshot/allocation churn by 62% on 3x --rect instances (R3-30)
		scanTicker := time.NewTicker(1200 * time.Millisecond)
		defer scanTicker.Stop()
		reportTicker := time.NewTicker(1200 * time.Millisecond)
		defer reportTicker.Stop()
		for {
			select {
			case <-stopBg:
				return
			case <-scanTicker.C:
				if syncPids() {
					emitState()
				}
			case <-reportTicker.C:
				emitState()
			}
		}
	}()

	// Monotonic wall-clock sample pacing (48kHz stereo int16) eliminates 15.6ms Windows tick drift & FIFO drops!
	const sampleRate = 48000
	const maxFramesPerWrite = 1920 // 40ms cap per burst
	mix := make([]int32, maxFramesPerWrite*2)
	outBytes := make([]byte, maxFramesPerWrite*4)

	startTime := time.Now()
	var totalFramesEmitted int64

	audioTicker := time.NewTicker(10 * time.Millisecond)
	defer audioTicker.Stop()

	for range audioTicker.C {
		elapsed := time.Since(startTime)
		targetFrames := (elapsed.Nanoseconds() * sampleRate) / int64(time.Second)
		framesToEmit := int(targetFrames - totalFramesEmitted)
		if framesToEmit < 240 { // wait until at least 5ms is due
			continue
		}
		if framesToEmit > maxFramesPerWrite {
			framesToEmit = maxFramesPerWrite
			totalFramesEmitted = targetFrames - int64(framesToEmit)
		}
		samplesNeeded := framesToEmit * 2
		clear(mix[:samplesNeeded])

		capMu.Lock()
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
			take := samplesNeeded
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
		capMu.Unlock()

		for i := 0; i < samplesNeeded; i++ {
			v := mix[i]
			if v > 32767 {
				v = 32767
			} else if v < -32768 {
				v = -32768
			}
			binary.LittleEndian.PutUint16(outBytes[i*2:i*2+2], uint16(int16(v)))
		}
		if _, err := os.Stdout.Write(outBytes[:samplesNeeded*2]); err != nil {
			return
		}
		totalFramesEmitted += int64(framesToEmit)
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

func parseHwndArg(raw string) (uintptr, error) {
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

func scanPidsForHwnd(targetHwnd uintptr) ([]pidInfo, bool) {
	ok, _, _ := procIsWindow.Call(targetHwnd)
	if ok == 0 {
		return nil, false
	}
	scanMu.Lock()
	defer func() {
		curScan = nil
		scanMu.Unlock()
	}()
	initEnumCallbacks()
	parents, names := snapshotParentMap()
	curScan = &scanCtx{
		selfPid:  uint32(os.Getpid()),
		names:    names,
		rawPids:  make(map[uint32]bool),
		seenHwnd: make(map[uintptr]bool, 16),
	}

	var pid uint32
	procGetWindowThreadProcId.Call(targetHwnd, uintptr(unsafe.Pointer(&pid)))
	if pid != 0 && pid != curScan.selfPid {
		exe := names[pid]
		cls := getClassName(targetHwnd)
		if exe == "applicationframehost.exe" || cls == "ApplicationFrameWindow" {
			collectUwpChildPids(curScan, targetHwnd, pid, curScan.rawPids)
		} else if !isIgnoredAudioExe(exe) {
			curScan.rawPids[pid] = true
		}
	}

	rawPids := curScan.rawPids
	curScan = nil
	var finalPids []pidInfo
	for p := range rawPids {
		hasAnc := false
		cur := parents[p]
		for depth := 0; depth < 12 && cur != 0; depth++ {
			if cur == p {
				break
			}
			if rawPids[cur] {
				hasAnc = true
				break
			}
			cur = parents[cur]
		}
		if !hasAnc {
			finalPids = append(finalPids, pidInfo{Pid: p, Exe: names[p]})
		}
	}
	return finalPids, true
}

func runHwndProcessLoopback(targetHwnd uintptr) {
	procTimeBeginPeriod.Call(1)
	defer procTimeEndPeriod.Call(1)
	procSetDpiAwarenessCtx.Call(^uintptr(3))

	hwndLabel := fmt.Sprintf("0x%X", targetHwnd)
	var capMu sync.Mutex
	capturers := make(map[uint32]*pidCapturer)
	failedUntil := make(map[uint32]time.Time)
	stopBg := make(chan struct{})
	defer close(stopBg)
	defer func() {
		capMu.Lock()
		for _, c := range capturers {
			c.stop()
		}
		capMu.Unlock()
	}()

	emitState := func() {
		capMu.Lock()
		apps := make([]pidInfo, 0, len(capturers))
		for _, c := range capturers {
			apps = append(apps, pidInfo{Pid: c.pid, Exe: c.exe, Peak: c.peak})
			c.peak = 0
		}
		capMu.Unlock()
		payload, _ := json.Marshal(struct {
			Hwnd string    `json:"hwnd"`
			Apps []pidInfo `json:"apps"`
		}{Hwnd: hwndLabel, Apps: apps})
		fmt.Fprintf(os.Stderr, "@AUDIO_STATE %s\n", payload)
	}

	syncHwndPids := func() (bool, bool) {
		wantedList, alive := scanPidsForHwnd(targetHwnd)
		if !alive {
			return false, false
		}
		wanted := make(map[uint32]string, len(wantedList))
		for _, info := range wantedList {
			wanted[info.Pid] = info.Exe
		}
		changed := false
		now := time.Now()
		var toStart []pidInfo

		capMu.Lock()
		for pid, c := range capturers {
			if _, ok := wanted[pid]; !ok {
				c.stop()
				delete(capturers, pid)
				changed = true
			}
		}
		for pid, exe := range wanted {
			if _, exists := capturers[pid]; !exists {
				if until, ok := failedUntil[pid]; ok && now.Before(until) {
					continue
				}
				toStart = append(toStart, pidInfo{Pid: pid, Exe: exe})
			}
		}
		capMu.Unlock()

		for _, info := range toStart {
			if c, err := startPidCapturer(info.Pid); err == nil {
				c.exe = info.Exe
				capMu.Lock()
				if _, exists := capturers[info.Pid]; !exists {
					capturers[info.Pid] = c
					changed = true
				} else {
					c.stop()
				}
				delete(failedUntil, info.Pid)
				capMu.Unlock()
			} else {
				failedUntil[info.Pid] = time.Now().Add(6 * time.Second)
			}
		}
		return changed, true
	}

	go func() {
		runtime.LockOSThread()
		procCoInitializeEx.Call(0, COINIT_MULTITHREADED)
		defer procCoUninitialize.Call()

		if _, alive := syncHwndPids(); !alive {
			os.Exit(0)
		}
		emitState()
		scanTicker := time.NewTicker(1500 * time.Millisecond)
		defer scanTicker.Stop()
		for {
			select {
			case <-stopBg:
				return
			case <-scanTicker.C:
				_, alive := syncHwndPids()
				if !alive {
					os.Exit(0)
				}
				emitState()
			}
		}
	}()

	const sampleRate = 48000
	const maxFramesPerWrite = 1920
	mix := make([]int32, maxFramesPerWrite*2)
	outBytes := make([]byte, maxFramesPerWrite*4)

	startTime := time.Now()
	var totalFramesEmitted int64

	audioTicker := time.NewTicker(10 * time.Millisecond)
	defer audioTicker.Stop()

	for range audioTicker.C {
		elapsed := time.Since(startTime)
		targetFrames := (elapsed.Nanoseconds() * sampleRate) / int64(time.Second)
		framesToEmit := int(targetFrames - totalFramesEmitted)
		if framesToEmit < 240 {
			continue
		}
		if framesToEmit > maxFramesPerWrite {
			framesToEmit = maxFramesPerWrite
			totalFramesEmitted = targetFrames - int64(framesToEmit)
		}
		samplesNeeded := framesToEmit * 2
		clear(mix[:samplesNeeded])

		capMu.Lock()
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
			take := samplesNeeded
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
		capMu.Unlock()

		for i := 0; i < samplesNeeded; i++ {
			v := mix[i]
			if v > 32767 {
				v = 32767
			} else if v < -32768 {
				v = -32768
			}
			binary.LittleEndian.PutUint16(outBytes[i*2:i*2+2], uint16(int16(v)))
		}
		if _, err := os.Stdout.Write(outBytes[:samplesNeeded*2]); err != nil {
			return
		}
		totalFramesEmitted += int64(framesToEmit)
	}
}

func main() {
	listFlag := flag.Bool("list", false, "List active playback audio endpoints as JSON")
	deviceFlag := flag.String("device", "default", "Playback device ID or 'default'")
	setDefaultFlag := flag.String("set-default", "", "Switch Windows default playback device to this ID")
	rectFlag := flag.String("rect", "", "Capture audio ONLY from apps on monitor rect x,y,w,h (Windows 11 Process Loopback)")
	hwndFlag := flag.String("hwnd", "", "Capture audio ONLY from the specific window HWND's process tree (Windows Mode)")
	probeRectFlag := flag.String("probe-rect", "", "Print JSON list of PIDs currently on monitor rect x,y,w,h and exit")
	flag.Parse()

	// Pin main goroutine to one OS thread for the COM apartment lifetime
	runtime.LockOSThread()
	procCoInitializeEx.Call(0, COINIT_MULTITHREADED)
	defer procCoUninitialize.Call()

	if *hwndFlag != "" {
		h, err := parseHwndArg(*hwndFlag)
		if err != nil {
			fmt.Fprintf(os.Stderr, "%v\n", err)
			os.Exit(1)
		}
		runHwndProcessLoopback(h)
		return
	}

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

	// Read base 18-byte WAVEFORMATEX first to avoid OOB read past small COM allocations
	baseHdr := unsafe.Slice((*byte)(unsafe.Pointer(pwfx)), 18)
	formatTag := binary.LittleEndian.Uint16(baseHdr[0:2])
	srcCh := int(binary.LittleEndian.Uint16(baseHdr[2:4]))
	srcRate := int(binary.LittleEndian.Uint32(baseHdr[4:8]))
	srcBlock := int(binary.LittleEndian.Uint16(baseHdr[12:14]))
	srcBits := int(binary.LittleEndian.Uint16(baseHdr[14:16]))
	cbSize := binary.LittleEndian.Uint16(baseHdr[16:18])

	isFloat := formatTag == WAVE_FORMAT_IEEE_FLOAT
	if formatTag == WAVE_FORMAT_EXTENSIBLE && cbSize >= 22 {
		extHdr := unsafe.Slice((*byte)(unsafe.Pointer(pwfx)), 40)
		subGuid := GUID{
			Data1: binary.LittleEndian.Uint32(extHdr[24:28]),
			Data2: binary.LittleEndian.Uint16(extHdr[28:30]),
			Data3: binary.LittleEndian.Uint16(extHdr[30:32]),
		}
		copy(subGuid.Data4[:], extHdr[32:40])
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
	if hrFailed(hr) {
		fmt.Fprintf(os.Stderr, "IAudioClient::Initialize failed: 0x%x\n", hr)
		os.Exit(1)
	}

	var capClient uintptr
	hr, _, _ = syscall.SyscallN(
		vtable(audioClient, 14), audioClient,
		uintptr(unsafe.Pointer(&IID_IAudioCaptureClient)),
		uintptr(unsafe.Pointer(&capClient)),
	)
	if hrFailed(hr) || capClient == 0 {
		fmt.Fprintf(os.Stderr, "GetService IAudioCaptureClient failed: 0x%x\n", hr)
		os.Exit(1)
	}
	defer comRelease(capClient)

	hr, _, _ = syscall.SyscallN(vtable(audioClient, 10), audioClient)
	if hrFailed(hr) {
		fmt.Fprintf(os.Stderr, "IAudioClient::Start failed: 0x%x\n", hr)
		os.Exit(1)
	}
	defer syscall.SyscallN(vtable(audioClient, 11), audioClient) // IAudioClient::Stop

	procTimeBeginPeriod.Call(1)
	defer procTimeEndPeriod.Call(1)

	const dstRate = 48000
	outBuf := make([]byte, 0, 16384)
	silenceBuf := make([]byte, 1920*4) // up to 40ms silence chunk
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	lastAudioAt := time.Now()
	lastSilenceEmit := time.Now()

	// Persistent linear-interpolation resampler state for non-48kHz DACs/Bluetooth devices
	var resamplePhase float64
	var prevL, prevR float32

	readChannelFloat := func(raw []byte, frameOff, ch int) float32 {
		bytesPerSample := srcBits / 8
		off := frameOff + ch*bytesPerSample
		if off+bytesPerSample > len(raw) {
			return 0
		}
		if isFloat && srcBits == 32 {
			v := math.Float32frombits(binary.LittleEndian.Uint32(raw[off : off+4]))
			if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
				return 0
			}
			return v
		}
		if !isFloat && srcBits == 32 {
			return float32(int32(binary.LittleEndian.Uint32(raw[off:off+4]))) / 2147483648.0
		}
		if !isFloat && srcBits == 24 {
			v := int32(raw[off]) | (int32(raw[off+1]) << 8) | (int32(int8(raw[off+2])) << 16)
			return float32(v) / 8388608.0
		}
		if srcBits == 16 {
			return float32(int16(binary.LittleEndian.Uint16(raw[off:off+2]))) / 32768.0
		}
		return 0
	}

	readStereoFrame := func(raw []byte, frameIdx int) (float32, float32) {
		base := frameIdx * srcBlock
		l := readChannelFloat(raw, base, 0)
		if srcCh <= 1 {
			return l, l
		}
		r := readChannelFloat(raw, base, 1)
		if srcCh >= 3 {
			// Standard downmix for 5.1/7.1 surround endpoints so center dialogue & surrounds aren't lost!
			c := readChannelFloat(raw, base, 2) * 0.7071
			l += c
			r += c
			if srcCh >= 6 {
				l += readChannelFloat(raw, base, 4) * 0.5
				r += readChannelFloat(raw, base, 5) * 0.5
			}
			if srcCh >= 8 {
				l += readChannelFloat(raw, base, 6) * 0.5
				r += readChannelFloat(raw, base, 7) * 0.5
			}
		}
		return l, r
	}

	for range ticker.C {
		wroteAny := false
		for {
			var pktFrames uint32
			hr, _, _ = syscall.SyscallN(vtable(capClient, 5), capClient, uintptr(unsafe.Pointer(&pktFrames)))
			if hrFailed(hr) {
				// Device unplugged / invalidated / format changed -> exit non-zero so StreamManager restarts cleanly!
				fmt.Fprintf(os.Stderr, "WASAPI GetNextPacketSize invalidated: 0x%x\n", uint32(hr))
				os.Exit(2)
			}
			if pktFrames == 0 {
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
			if hrFailed(hr) {
				fmt.Fprintf(os.Stderr, "WASAPI GetBuffer invalidated: 0x%x\n", uint32(hr))
				os.Exit(2)
			}
			if uint32(hr) == AUDCLNT_S_BUFFER_EMPTY || numFrames == 0 {
				if numFrames == 0 && uint32(hr) == 0 {
					syscall.SyscallN(vtable(capClient, 4), capClient, 0)
				}
				break
			}

			wroteAny = true
			now := time.Now()
			lastAudioAt = now
			lastSilenceEmit = now
			nIn := int(numFrames)

			if (flags&AUDCLNT_BUFFERFLAGS_SILENT) != 0 || dataPtr == 0 {
				outFrames := nIn
				if srcRate != dstRate && srcRate > 0 {
					step := float64(srcRate) / float64(dstRate)
					outFrames = int(math.Floor((float64(nIn) - resamplePhase) / step))
					if outFrames < 0 {
						outFrames = 0
					}
					resamplePhase = resamplePhase + float64(outFrames)*step - float64(nIn)
				}
				prevL, prevR = 0, 0
				needBytes := outFrames * 4
				if cap(outBuf) < needBytes {
					outBuf = make([]byte, needBytes)
				} else {
					outBuf = outBuf[:needBytes]
				}
				clear(outBuf)
			} else {
				rawLen := nIn * srcBlock
				raw := unsafe.Slice((*byte)(unsafe.Pointer(dataPtr)), rawLen)
				if srcRate == dstRate || srcRate <= 0 {
					needBytes := nIn * 4
					if cap(outBuf) < needBytes {
						outBuf = make([]byte, needBytes)
					} else {
						outBuf = outBuf[:needBytes]
					}
					for i := 0; i < nIn; i++ {
						lf, rf := readStereoFrame(raw, i)
						binary.LittleEndian.PutUint16(outBuf[i*4:i*4+2], uint16(clampInt16(lf)))
						binary.LittleEndian.PutUint16(outBuf[i*4+2:i*4+4], uint16(clampInt16(rf)))
					}
				} else {
					// Linear interpolation resampler with continuous phase accumulator (zero aliasing/drift!)
					step := float64(srcRate) / float64(dstRate)
					outBuf = outBuf[:0]
					pos := resamplePhase
					for pos < float64(nIn) {
						idx := int(math.Floor(pos))
						frac := float32(pos - float64(idx))
						var l0, r0, l1, r1 float32
						if idx < 0 {
							l0, r0 = prevL, prevR
							l1, r1 = readStereoFrame(raw, 0)
						} else if idx+1 < nIn {
							l0, r0 = readStereoFrame(raw, idx)
							l1, r1 = readStereoFrame(raw, idx+1)
						} else {
							l0, r0 = readStereoFrame(raw, nIn-1)
							l1, r1 = l0, r0
						}
						lf := l0 + (l1-l0)*frac
						rf := r0 + (r1-r0)*frac
						var pair [4]byte
						binary.LittleEndian.PutUint16(pair[0:2], uint16(clampInt16(lf)))
						binary.LittleEndian.PutUint16(pair[2:4], uint16(clampInt16(rf)))
						outBuf = append(outBuf, pair[:]...)
						pos += step
					}
					resamplePhase = pos - float64(nIn)
					prevL, prevR = readStereoFrame(raw, nIn-1)
				}
			}

			syscall.SyscallN(vtable(capClient, 4), capClient, uintptr(numFrames))
			if len(outBuf) > 0 {
				if _, err := os.Stdout.Write(outBuf); err != nil {
					return
				}
			}
		}

		// Pace silence accurately using monotonic phase accumulator so audio stays locked to exact 48,000 Hz (0% A/V clock drift!)
		if !wroteAny && time.Since(lastAudioAt) >= 15*time.Millisecond {
			now := time.Now()
			dt := now.Sub(lastSilenceEmit)
			if dt > 120*time.Millisecond {
				// Prevent burst dump after long WASAPI pause
				lastSilenceEmit = now.Add(-40 * time.Millisecond)
				dt = 40 * time.Millisecond
			}
			silFrames := int((dt.Nanoseconds() * dstRate) / int64(time.Second))
			if silFrames >= 480 { // >= 10ms chunk
				if silFrames > 1920 {
					silFrames = 1920
				}
				// Advance by exact emitted sample duration instead of snapping to wall clock (preserves fractional remainder)
				lastSilenceEmit = lastSilenceEmit.Add(time.Duration(int64(silFrames) * int64(time.Second) / dstRate))
				if _, err := os.Stdout.Write(silenceBuf[:silFrames*4]); err != nil {
					return
				}
			}
		}
	}
}
