//go:build windows

package helper

import (
	"time"
	"unsafe"
)

// The Windows Hello prompt of KeyCredentialManager is shown by a separate Windows process (CredentialUIBroker.exe), and the API
// takes no owner window. Called from a program in the background (this helper, started by the gateway), Windows opens it BEHIND
// the browser and only flashes it in the taskbar; with face recognition the prompt may even fail when it stays in the background
// (reported by Bitwarden). Measured on the owner's Windows 11 VM 2026-12-01: the PIN prompt only flashed in the taskbar.
//
// What Chrome (crypto/user_verifying_key_win.cc), Bitwarden and others do, and what this does: while a prompt is pending, look for
// its window for a few seconds and bring it to the front ONCE. Windows refuses a foreground change from a background program, so
// the call runs with this thread's input attached to the thread of the current foreground window (the browser the person just
// clicked in), which Windows allows. If Windows still refuses, the window is flashed, as before. Nothing is typed or clicked for
// the person, and no other window is touched.
//
// The window class is not a documented contract. If it changes, nothing is found and the prompt behaves as before (it flashes).

const (
	helloDialogClass = "Credential Dialog Xaml Host"
	frontLookFor     = 5 * time.Second
	flashwAll        = 0x3
	flashwTimerNoFg  = 0xC
)

var (
	user32                       = systemDLL("user32.dll")
	procFindWindowW              = user32.NewProc("FindWindowW")
	procIsWindowVisible          = user32.NewProc("IsWindowVisible")
	procGetForegroundWindow      = user32.NewProc("GetForegroundWindow")
	procGetWindowThreadProcessId = user32.NewProc("GetWindowThreadProcessId")
	procAttachThreadInput        = user32.NewProc("AttachThreadInput")
	procSetForegroundWindow      = user32.NewProc("SetForegroundWindow")
	procBringWindowToTop         = user32.NewProc("BringWindowToTop")
	procFlashWindowEx            = user32.NewProc("FlashWindowEx")
	procGetCurrentThreadId       = kernel32ForFront.NewProc("GetCurrentThreadId")
	kernel32ForFront             = systemDLL("kernel32.dll")
	helloDialogClassUTF16        = mustUTF16(helloDialogClass)
)

func mustUTF16(s string) []uint16 {
	out := make([]uint16, 0, len(s)+1)
	for _, r := range s {
		out = append(out, uint16(r))
	}
	return append(out, 0)
}

type flashInfo struct {
	cbSize    uint32
	hwnd      uintptr
	dwFlags   uint32
	uCount    uint32
	dwTimeout uint32
}

// LastFront says what the last prompt's window did: "front" (brought to the front), "flashed" (Windows refused; it flashes in the
// taskbar), "already" (it was in front by itself), or "not_found" (no prompt window within the time). For the debug measurement only.
var LastFront = "not_found"

// fronter brings ONE prompt window to the front. tick is called from the await loop while the operation runs.
type fronter struct {
	start time.Time
	done  bool
}

func newFronter() *fronter {
	LastFront = "not_found"
	return &fronter{start: time.Now()}
}

func (f *fronter) tick() {
	if f.done {
		return
	}
	if time.Since(f.start) > frontLookFor {
		f.done = true
		return
	}
	hwnd, _, _ := procFindWindowW.Call(uintptr(unsafe.Pointer(&helloDialogClassUTF16[0])), 0)
	if hwnd == 0 {
		return
	}
	if v, _, _ := procIsWindowVisible.Call(hwnd); v == 0 {
		return
	}
	f.done = true
	LastFront = bringToFront(hwnd)
}

func bringToFront(hwnd uintptr) string {
	fg, _, _ := procGetForegroundWindow.Call()
	if fg == hwnd {
		return "already"
	}
	me, _, _ := procGetCurrentThreadId.Call()
	var fgThread uintptr
	if fg != 0 {
		fgThread, _, _ = procGetWindowThreadProcessId.Call(fg, 0)
	}
	attached := false
	if fgThread != 0 && fgThread != me {
		r, _, _ := procAttachThreadInput.Call(me, fgThread, 1)
		attached = r != 0
	}
	procBringWindowToTop.Call(hwnd)
	procSetForegroundWindow.Call(hwnd)
	if attached {
		procAttachThreadInput.Call(me, fgThread, 0)
	}
	if now, _, _ := procGetForegroundWindow.Call(); now == hwnd {
		return "front"
	}
	fi := flashInfo{hwnd: hwnd, dwFlags: flashwAll | flashwTimerNoFg}
	fi.cbSize = uint32(unsafe.Sizeof(fi))
	procFlashWindowEx.Call(uintptr(unsafe.Pointer(&fi)))
	return "flashed"
}
