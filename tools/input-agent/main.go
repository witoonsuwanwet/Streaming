package main

import (
	"bufio"
	"encoding/json"
	"math"
	"os"
	"strings"
	"syscall"
	"unicode/utf16"
	"unsafe"
)

var (
	user32                         = syscall.NewLazyDLL("user32.dll")
	procSendInput                  = user32.NewProc("SendInput")
	procGetSystemMetrics           = user32.NewProc("GetSystemMetrics")
	procSetProcessDpiAwarenessCtx  = user32.NewProc("SetProcessDpiAwarenessContext")
)

const (
	INPUT_MOUSE    = 0
	INPUT_KEYBOARD = 1

	MOUSEEVENTF_MOVE        = 0x0001
	MOUSEEVENTF_LEFTDOWN    = 0x0002
	MOUSEEVENTF_LEFTUP      = 0x0004
	MOUSEEVENTF_RIGHTDOWN   = 0x0008
	MOUSEEVENTF_RIGHTUP     = 0x0010
	MOUSEEVENTF_MIDDLEDOWN  = 0x0020
	MOUSEEVENTF_MIDDLEUP    = 0x0040
	MOUSEEVENTF_WHEEL       = 0x0800
	MOUSEEVENTF_VIRTUALDESK = 0x4000
	MOUSEEVENTF_ABSOLUTE    = 0x8000

	KEYEVENTF_EXTENDEDKEY = 0x0001
	KEYEVENTF_KEYUP       = 0x0002
	KEYEVENTF_UNICODE     = 0x0004

	SM_XVIRTUALSCREEN  = 76
	SM_YVIRTUALSCREEN  = 77
	SM_CXVIRTUALSCREEN = 78
	SM_CYVIRTUALSCREEN = 79
)

// Windows 64-bit INPUT struct (40 bytes total)
type mouseInput struct {
	dx          int32
	dy          int32
	mouseData   uint32
	dwFlags     uint32
	time        uint32
	dwExtraInfo uintptr
}

type keybdInput struct {
	wVk         uint16
	wScan       uint16
	dwFlags     uint32
	time        uint32
	dwExtraInfo uintptr
	_pad        [8]byte
}

type inputMouse struct {
	typ uint32
	_   uint32
	mi  mouseInput
}

type inputKeybd struct {
	typ uint32
	_   uint32
	ki  keybdInput
}

type Command struct {
	T     string `json:"t"`
	X     int    `json:"x"`
	Y     int    `json:"y"`
	Btn   int    `json:"btn"`
	Dy    int    `json:"dy"`
	Key   string `json:"key"`
	Text  string `json:"text"`
	Ctrl  bool   `json:"ctrl"`
	Alt   bool   `json:"alt"`
	Shift bool   `json:"shift"`
}

func getSystemMetrics(idx uintptr) int32 {
	r, _, _ := procGetSystemMetrics.Call(idx)
	return int32(r)
}

func sendMouseInput(mi mouseInput) {
	in := inputMouse{typ: INPUT_MOUSE, mi: mi}
	procSendInput.Call(1, uintptr(unsafe.Pointer(&in)), unsafe.Sizeof(in))
}

func sendKeyInput(ki keybdInput) {
	in := inputKeybd{typ: INPUT_KEYBOARD, ki: ki}
	procSendInput.Call(1, uintptr(unsafe.Pointer(&in)), unsafe.Sizeof(in))
}

func toVirtualCoords(x, y int) (int32, int32) {
	vx := getSystemMetrics(SM_XVIRTUALSCREEN)
	vy := getSystemMetrics(SM_YVIRTUALSCREEN)
	vw := getSystemMetrics(SM_CXVIRTUALSCREEN)
	vh := getSystemMetrics(SM_CYVIRTUALSCREEN)
	if vw <= 1 {
		vw = 1920
	}
	if vh <= 1 {
		vh = 1080
	}
	nx := int32(math.Round(float64(int32(x)-vx) * 65535.0 / float64(vw-1)))
	ny := int32(math.Round(float64(int32(y)-vy) * 65535.0 / float64(vh-1)))
	return nx, ny
}

func moveTo(x, y int) {
	nx, ny := toVirtualCoords(x, y)
	sendMouseInput(mouseInput{
		dx:      nx,
		dy:      ny,
		dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
	})
}

func mouseBtnFlags(btn int) (uint32, uint32) {
	switch btn {
	case 1:
		return MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP
	case 2:
		return MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP
	default:
		return MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP
	}
}

func sendUnicodeText(s string) {
	units := utf16.Encode([]rune(s))
	for _, u := range units {
		if u == '\n' {
			tapVK(0x0D, false)
			continue
		}
		if u == '\r' {
			continue
		}
		sendKeyInput(keybdInput{wScan: u, dwFlags: KEYEVENTF_UNICODE})
		sendKeyInput(keybdInput{wScan: u, dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP})
	}
}

func keyDownVK(vk uint16, ext bool) {
	var flags uint32
	if ext {
		flags |= KEYEVENTF_EXTENDEDKEY
	}
	sendKeyInput(keybdInput{wVk: vk, dwFlags: flags})
}

func keyUpVK(vk uint16, ext bool) {
	flags := uint32(KEYEVENTF_KEYUP)
	if ext {
		flags |= KEYEVENTF_EXTENDEDKEY
	}
	sendKeyInput(keybdInput{wVk: vk, dwFlags: flags})
}

func tapVK(vk uint16, ext bool) {
	keyDownVK(vk, ext)
	keyUpVK(vk, ext)
}

var specialKeys = map[string]struct {
	vk  uint16
	ext bool
}{
	"Enter":      {0x0D, false},
	"Backspace":  {0x08, false},
	"Tab":        {0x09, false},
	"Escape":     {0x1B, false},
	" ":          {0x20, false},
	"Space":      {0x20, false},
	"Delete":     {0x2E, true},
	"Insert":     {0x2D, true},
	"Home":       {0x24, true},
	"End":        {0x23, true},
	"PageUp":     {0x21, true},
	"PageDown":   {0x22, true},
	"ArrowLeft":  {0x25, true},
	"ArrowUp":    {0x26, true},
	"ArrowRight": {0x27, true},
	"ArrowDown":  {0x28, true},
	"F1":         {0x70, false},
	"F2":         {0x71, false},
	"F3":         {0x72, false},
	"F4":         {0x73, false},
	"F5":         {0x74, false},
	"F6":         {0x75, false},
	"F7":         {0x76, false},
	"F8":         {0x77, false},
	"F9":         {0x78, false},
	"F10":        {0x79, false},
	"F11":        {0x7A, false},
	"F12":        {0x7B, false},
	"Meta":       {0x5B, true},
}

func handleKey(cmd Command) {
	// If Ctrl or Alt modifier is held, send via Virtual Key so shortcuts (Ctrl+C/V/A/Z, Alt+F4) work cleanly
	if cmd.Ctrl || cmd.Alt {
		var vk uint16
		var ext bool
		if sp, ok := specialKeys[cmd.Key]; ok {
			vk, ext = sp.vk, sp.ext
		} else if len(cmd.Key) == 1 {
			c := strings.ToUpper(cmd.Key)[0]
			if (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
				vk = uint16(c)
			}
		}
		if vk == 0 {
			return
		}
		if cmd.Ctrl {
			keyDownVK(0x11, false)
		}
		if cmd.Alt {
			keyDownVK(0x12, false)
		}
		if cmd.Shift {
			keyDownVK(0x10, false)
		}
		tapVK(vk, ext)
		if cmd.Shift {
			keyUpVK(0x10, false)
		}
		if cmd.Alt {
			keyUpVK(0x12, false)
		}
		if cmd.Ctrl {
			keyUpVK(0x11, false)
		}
		return
	}

	if sp, ok := specialKeys[cmd.Key]; ok {
		if cmd.Shift {
			keyDownVK(0x10, false)
		}
		tapVK(sp.vk, sp.ext)
		if cmd.Shift {
			keyUpVK(0x10, false)
		}
		return
	}

	// Any printable character (Thai, English, symbols) -> Unicode direct injection
	if len([]rune(cmd.Key)) == 1 {
		sendUnicodeText(cmd.Key)
	}
}

func main() {
	// Enable Per-Monitor DPI Awareness V2 so virtual screen metrics match physical pixels
	dpiCtx := ^uintptr(3) // (IntPtr)(-4)
	procSetProcessDpiAwarenessCtx.Call(dpiCtx)

	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)

	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var cmd Command
		if err := json.Unmarshal(line, &cmd); err != nil {
			continue
		}
		switch cmd.T {
		case "move":
			moveTo(cmd.X, cmd.Y)
		case "down":
			nx, ny := toVirtualCoords(cmd.X, cmd.Y)
			downFlag, _ := mouseBtnFlags(cmd.Btn)
			sendMouseInput(mouseInput{
				dx:      nx,
				dy:      ny,
				dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | downFlag,
			})
		case "up":
			nx, ny := toVirtualCoords(cmd.X, cmd.Y)
			_, upFlag := mouseBtnFlags(cmd.Btn)
			sendMouseInput(mouseInput{
				dx:      nx,
				dy:      ny,
				dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | upFlag,
			})
		case "click":
			nx, ny := toVirtualCoords(cmd.X, cmd.Y)
			downFlag, upFlag := mouseBtnFlags(cmd.Btn)
			sendMouseInput(mouseInput{
				dx:      nx,
				dy:      ny,
				dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | downFlag,
			})
			sendMouseInput(mouseInput{dwFlags: upFlag})
		case "dblclick":
			nx, ny := toVirtualCoords(cmd.X, cmd.Y)
			for i := 0; i < 2; i++ {
				sendMouseInput(mouseInput{
					dx:      nx,
					dy:      ny,
					dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_LEFTDOWN,
				})
				sendMouseInput(mouseInput{dwFlags: MOUSEEVENTF_LEFTUP})
			}
		case "wheel":
			if cmd.X != 0 || cmd.Y != 0 {
				moveTo(cmd.X, cmd.Y)
			}
			sendMouseInput(mouseInput{
				mouseData: uint32(int32(cmd.Dy)),
				dwFlags:   MOUSEEVENTF_WHEEL,
			})
		case "key":
			handleKey(cmd)
		case "text":
			sendUnicodeText(cmd.Text)
		}
	}
}
