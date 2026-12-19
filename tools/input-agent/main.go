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
	user32                        = syscall.NewLazyDLL("user32.dll")
	procSendInput                 = user32.NewProc("SendInput")
	procGetSystemMetrics          = user32.NewProc("GetSystemMetrics")
	procSetProcessDpiAwarenessCtx = user32.NewProc("SetProcessDpiAwarenessContext")
	procMapVirtualKeyW            = user32.NewProc("MapVirtualKeyW")
	procVkKeyScanW                = user32.NewProc("VkKeyScanW")
	procVkKeyScanExW              = user32.NewProc("VkKeyScanExW")
	procGetForegroundWindow       = user32.NewProc("GetForegroundWindow")
	procGetWindowThreadProcessId  = user32.NewProc("GetWindowThreadProcessId")
	procGetKeyboardLayout         = user32.NewProc("GetKeyboardLayout")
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
	X     *int   `json:"x"`
	Y     *int   `json:"y"`
	Btn   int    `json:"btn"`
	Dy    int    `json:"dy"`
	Key   string `json:"key"`
	Code  string `json:"code"`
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

func sendKeyInputs(ins []inputKeybd) {
	if len(ins) == 0 {
		return
	}
	procSendInput.Call(uintptr(len(ins)), uintptr(unsafe.Pointer(&ins[0])), unsafe.Sizeof(ins[0]))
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
	if nx < 0 {
		nx = 0
	} else if nx > 65535 {
		nx = 65535
	}
	if ny < 0 {
		ny = 0
	} else if ny > 65535 {
		ny = 65535
	}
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

func mapScanCode(vk uint16) uint16 {
	r, _, _ := procMapVirtualKeyW.Call(uintptr(vk), 0)
	return uint16(r & 0xFFFF)
}

func makeKeyEvent(vk uint16, ext bool, keyUp bool) inputKeybd {
	var flags uint32
	if ext {
		flags |= KEYEVENTF_EXTENDEDKEY
	}
	if keyUp {
		flags |= KEYEVENTF_KEYUP
	}
	return inputKeybd{
		typ: INPUT_KEYBOARD,
		ki: keybdInput{
			wVk:     vk,
			wScan:   mapScanCode(vk),
			dwFlags: flags,
		},
	}
}

func sendUnicodeText(s string) {
	units := utf16.Encode([]rune(s))
	ins := make([]inputKeybd, 0, len(units)*2)
	for i := 0; i < len(units); i++ {
		u := units[i]
		if u == '\n' {
			ins = append(ins, makeKeyEvent(0x0D, false, false), makeKeyEvent(0x0D, false, true))
			continue
		}
		if u == '\r' {
			continue
		}
		// Batch UTF-16 surrogate pairs (emojis) so apps receive them atomically
		if u >= 0xD800 && u <= 0xDBFF && i+1 < len(units) && units[i+1] >= 0xDC00 && units[i+1] <= 0xDFFF {
			u2 := units[i+1]
			ins = append(ins,
				inputKeybd{typ: INPUT_KEYBOARD, ki: keybdInput{wScan: u, dwFlags: KEYEVENTF_UNICODE}},
				inputKeybd{typ: INPUT_KEYBOARD, ki: keybdInput{wScan: u2, dwFlags: KEYEVENTF_UNICODE}},
				inputKeybd{typ: INPUT_KEYBOARD, ki: keybdInput{wScan: u, dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP}},
				inputKeybd{typ: INPUT_KEYBOARD, ki: keybdInput{wScan: u2, dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP}},
			)
			i++
			continue
		}
		ins = append(ins,
			inputKeybd{typ: INPUT_KEYBOARD, ki: keybdInput{wScan: u, dwFlags: KEYEVENTF_UNICODE}},
			inputKeybd{typ: INPUT_KEYBOARD, ki: keybdInput{wScan: u, dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP}},
		)
	}
	sendKeyInputs(ins)
}

var oemKeys = map[string]uint16{
	"-": 0xBD, "_": 0xBD,
	"=": 0xBB, "+": 0xBB,
	"[": 0xDB, "{": 0xDB,
	"]": 0xDD, "}": 0xDD,
	"\\": 0xDC, "|": 0xDC,
	";": 0xBA, ":": 0xBA,
	"'": 0xDE, "\"": 0xDE,
	",": 0xBC, "<": 0xBC,
	".": 0xBE, ">": 0xBE,
	"/": 0xBF, "?": 0xBF,
	"`": 0xC0, "~": 0xC0,
}

func vkFromCode(code string) uint16 {
	if len(code) == 4 && strings.HasPrefix(code, "Key") {
		c := code[3]
		if c >= 'A' && c <= 'Z' {
			return uint16(c)
		}
	}
	if len(code) == 6 && strings.HasPrefix(code, "Digit") {
		c := code[5]
		if c >= '0' && c <= '9' {
			return uint16(c)
		}
	}
	return 0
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
	const (
		vkLControl = 0xA2
		vkLMenu    = 0xA4
		vkLShift   = 0xA0
	)
	// If Ctrl or Alt modifier is held, send entire chord atomically in ONE SendInput call so modifiers never stick!
	if cmd.Ctrl || cmd.Alt {
		var vk uint16
		var ext bool
		if sp, ok := specialKeys[cmd.Key]; ok {
			vk, ext = sp.vk, sp.ext
		} else if ov, ok := oemKeys[cmd.Key]; ok {
			vk = ov
		} else if len(cmd.Key) == 1 {
			c := strings.ToUpper(cmd.Key)[0]
			if (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
				vk = uint16(c)
			}
		}
		// Fallback for Thai / non-Latin IME layouts via physical KeyboardEvent.code or VkKeyScanW
		if vk == 0 && cmd.Code != "" {
			vk = vkFromCode(cmd.Code)
		}
		if vk == 0 {
			runes := []rune(cmd.Key)
			if len(runes) == 1 {
				// Use focused window's active keyboard layout (Thai/English) instead of input-agent's own layout (R3-28)
				var hkl uintptr
				fgHwnd, _, _ := procGetForegroundWindow.Call()
				if fgHwnd != 0 {
					tid, _, _ := procGetWindowThreadProcessId.Call(fgHwnd, 0)
					if tid != 0 {
						hkl, _, _ = procGetKeyboardLayout.Call(tid)
					}
				}
				var r uintptr
				if hkl != 0 && procVkKeyScanExW.Find() == nil {
					r, _, _ = procVkKeyScanExW.Call(uintptr(uint16(runes[0])), hkl)
				} else {
					r, _, _ = procVkKeyScanW.Call(uintptr(uint16(runes[0])))
				}
				v := int16(r)
				if v != -1 {
					vk = uint16(v & 0xFF)
				}
			}
		}
		if vk == 0 {
			return
		}
		ins := make([]inputKeybd, 0, 8)
		if cmd.Ctrl {
			ins = append(ins, makeKeyEvent(vkLControl, false, false))
		}
		if cmd.Alt {
			ins = append(ins, makeKeyEvent(vkLMenu, false, false))
		}
		if cmd.Shift {
			ins = append(ins, makeKeyEvent(vkLShift, false, false))
		}
		ins = append(ins, makeKeyEvent(vk, ext, false), makeKeyEvent(vk, ext, true))
		if cmd.Shift {
			ins = append(ins, makeKeyEvent(vkLShift, false, true))
		}
		if cmd.Alt {
			ins = append(ins, makeKeyEvent(vkLMenu, false, true))
		}
		if cmd.Ctrl {
			ins = append(ins, makeKeyEvent(vkLControl, false, true))
		}
		sendKeyInputs(ins)
		return
	}

	if sp, ok := specialKeys[cmd.Key]; ok {
		ins := make([]inputKeybd, 0, 4)
		if cmd.Shift {
			ins = append(ins, makeKeyEvent(vkLShift, false, false))
		}
		ins = append(ins, makeKeyEvent(sp.vk, sp.ext, false), makeKeyEvent(sp.vk, sp.ext, true))
		if cmd.Shift {
			ins = append(ins, makeKeyEvent(vkLShift, false, true))
		}
		sendKeyInputs(ins)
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

	var heldBtns uint8 // bit0=left, bit1=middle, bit2=right
	releaseAllHeld := func() {
		for b := 0; b <= 2; b++ {
			if (heldBtns & (1 << uint(b))) != 0 {
				_, upFlag := mouseBtnFlags(b)
				sendMouseInput(mouseInput{dwFlags: upFlag})
				heldBtns &^= (1 << uint(b))
			}
		}
	}
	defer releaseAllHeld()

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
		xVal, yVal := 0, 0
		hasPos := cmd.X != nil && cmd.Y != nil
		if hasPos {
			xVal, yVal = *cmd.X, *cmd.Y
		}
		btnBit := uint8(1 << uint(cmd.Btn&3))
		switch cmd.T {
		case "reset":
			releaseAllHeld()
		case "move":
			moveTo(xVal, yVal)
		case "down":
			nx, ny := toVirtualCoords(xVal, yVal)
			downFlag, _ := mouseBtnFlags(cmd.Btn)
			heldBtns |= btnBit
			sendMouseInput(mouseInput{
				dx:      nx,
				dy:      ny,
				dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | downFlag,
			})
		case "up":
			nx, ny := toVirtualCoords(xVal, yVal)
			_, upFlag := mouseBtnFlags(cmd.Btn)
			heldBtns &^= btnBit
			sendMouseInput(mouseInput{
				dx:      nx,
				dy:      ny,
				dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | upFlag,
			})
		case "click":
			nx, ny := toVirtualCoords(xVal, yVal)
			downFlag, upFlag := mouseBtnFlags(cmd.Btn)
			sendMouseInput(mouseInput{
				dx:      nx,
				dy:      ny,
				dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | downFlag,
			})
			sendMouseInput(mouseInput{dwFlags: upFlag})
		case "dblclick":
			nx, ny := toVirtualCoords(xVal, yVal)
			for i := 0; i < 2; i++ {
				sendMouseInput(mouseInput{
					dx:      nx,
					dy:      ny,
					dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_LEFTDOWN,
				})
				sendMouseInput(mouseInput{dwFlags: MOUSEEVENTF_LEFTUP})
			}
		case "wheel":
			if hasPos {
				moveTo(xVal, yVal)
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
