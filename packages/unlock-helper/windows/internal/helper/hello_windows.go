//go:build windows

package helper

import (
	"runtime"
	"syscall"
	"time"
	"unsafe"
)

// Windows Hello keys through WinRT (Windows.Security.Credentials.KeyCredentialManager), called from Go without cgo:
// RoGetActivationFactory for the statics, vtable calls by index, IAsyncInfo polled for completion (no completion
// handler object is needed). Interface ids and method order are those of the Windows SDK metadata
// (windows.security.credentials.idl, windows.security.cryptography.idl).
//
// Why this and not NCrypt with the "Microsoft Passport Key Storage Provider": that provider is what KeyCredentialManager
// uses underneath, but its key naming, its UI and the way it binds a key to an app are not documented for direct
// use; KeyCredentialManager is the documented API, and it is what was measured on a Windows 11 machine (IsSupportedAsync,
// RequestCreateAsync with the Hello prompt, RequestSignAsync with the PIN at every call, OpenAsync of an existing key).

var (
	combase                    = systemDLL("combase.dll")
	procRoInitialize           = combase.NewProc("RoInitialize")
	procRoGetActivationFactory = combase.NewProc("RoGetActivationFactory")
	procWindowsCreateString    = combase.NewProc("WindowsCreateString")
	procWindowsDeleteString    = combase.NewProc("WindowsDeleteString")
	procCoTaskMemFree          = combase.NewProc("CoTaskMemFree")
)

type winGUID struct {
	d1     uint32
	d2, d3 uint16
	d4     [8]byte
}

var (
	iidKeyCredentialManagerStatics = winGUID{0x6aac468b, 0x0ef1, 0x4ce0, [8]byte{0x82, 0x90, 0x41, 0x06, 0xda, 0x6a, 0x63, 0xb5}}
	iidCryptographicBufferStatics  = winGUID{0x320b7e22, 0x3cb0, 0x4cdf, [8]byte{0x86, 0x63, 0x1d, 0x28, 0x91, 0x00, 0x65, 0xeb}}
	iidAsyncInfo                   = winGUID{0x00000036, 0x0000, 0x0000, [8]byte{0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46}}
)

// IInspectable: 0 QueryInterface, 1 AddRef, 2 Release, 3 GetIids, 4 GetRuntimeClassName, 5 GetTrustLevel.
const (
	vtQueryInterface = 0
	vtRelease        = 2
	// IKeyCredentialManagerStatics
	vtIsSupportedAsync   = 6
	vtRequestCreateAsync = 8
	vtOpenAsync          = 9
	vtDeleteAsync        = 10
	// IKeyCredentialRetrievalResult / IKeyCredentialOperationResult
	vtRetrievalCredential = 6
	vtRetrievalStatus     = 7
	vtOperationResult     = 6
	vtOperationStatus     = 7
	// IKeyCredential
	vtRetrievePublicKey = 7
	vtRequestSignAsync  = 9
	// IAsyncInfo
	vtAsyncStatus    = 7
	vtAsyncErrorCode = 8
	// IAsyncOperation<T> / IAsyncAction
	vtGetResults = 8
	// ICryptographicBufferStatics
	vtCreateFromByteArray = 9
	vtCopyToByteArray     = 10

	roInitMultithreaded   = 1
	createFailIfExists    = 1
	asyncStarted          = 0
	asyncCompleted        = 1
	asyncCanceled         = 2
	helloMaxWait          = 10 * time.Minute
	hresultCancelled      = 0x800704C7 // ERROR_CANCELLED
	hresultChangedMode    = 0x80010106 // RPC_E_CHANGED_MODE
	hresultNotImplemented = 0x80004001
)

// comObj is a COM interface pointer: its first word is the vtable. The array is larger than any vtable used here and
// only indexed, never iterated.
type comObj struct{ vtbl *[64]uintptr }

func (o *comObj) call(i int, args ...uintptr) uint32 {
	r, _, _ := syscall.SyscallN(o.vtbl[i], append([]uintptr{uintptr(unsafe.Pointer(o))}, args...)...)
	return uint32(r)
}

func (o *comObj) release() {
	if o != nil {
		o.call(vtRelease)
	}
}

func failed(hr uint32) bool { return hr&0x80000000 != 0 }

func hrError(what string, hr uint32) error {
	if hr == hresultCancelled {
		return Err("user_cancelled", "The person cancelled.")
	}
	return Err("internal", what+" failed (0x"+hex32(hr)+").")
}

func hex32(v uint32) string {
	const digits = "0123456789ABCDEF"
	b := make([]byte, 8)
	for i := 7; i >= 0; i-- {
		b[i] = digits[v&0xf]
		v >>= 4
	}
	return string(b)
}

type hstring uintptr

func newHString(s string) (hstring, error) {
	u, err := syscall.UTF16FromString(s)
	if err != nil {
		return 0, Err("bad_request", "Bad name.")
	}
	var h hstring
	r, _, _ := procWindowsCreateString.Call(uintptr(unsafe.Pointer(&u[0])), uintptr(len(u)-1), uintptr(unsafe.Pointer(&h)))
	if failed(uint32(r)) {
		return 0, hrError("WindowsCreateString", uint32(r))
	}
	return h, nil
}

func (h hstring) free() {
	if h != 0 {
		procWindowsDeleteString.Call(uintptr(h))
	}
}

// winrt runs fn on one OS thread inside the multithreaded apartment.
func winrt(fn func() error) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	r, _, _ := procRoInitialize.Call(roInitMultithreaded)
	if failed(uint32(r)) && uint32(r) != hresultChangedMode {
		return hrError("RoInitialize", uint32(r))
	}
	return fn()
}

func factory(class string, iid *winGUID) (*comObj, error) {
	h, err := newHString(class)
	if err != nil {
		return nil, err
	}
	defer h.free()
	var f *comObj
	r, _, _ := procRoGetActivationFactory.Call(uintptr(h), uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(&f)))
	if failed(uint32(r)) || f == nil {
		if uint32(r) == 0x80040154 || uint32(r) == hresultNotImplemented { // REGDB_E_CLASSNOTREG
			return nil, Err("no_secure_hardware", "Windows Hello keys are not available on this Windows.")
		}
		return nil, hrError("RoGetActivationFactory "+class, uint32(r))
	}
	return f, nil
}

// await polls an IAsyncOperation / IAsyncAction until it is done. The prompt is on screen meanwhile.
func await(op *comObj) error {
	var info *comObj
	if hr := op.call(vtQueryInterface, uintptr(unsafe.Pointer(&iidAsyncInfo)), uintptr(unsafe.Pointer(&info))); failed(hr) || info == nil {
		return hrError("IAsyncInfo", hr)
	}
	defer info.release()
	deadline := time.Now().Add(helloMaxWait)
	front := newFronter() // bring the prompt's window to the front once (foreground_windows.go)
	for {
		var st uint32
		if hr := info.call(vtAsyncStatus, uintptr(unsafe.Pointer(&st))); failed(hr) {
			return hrError("IAsyncInfo.Status", hr)
		}
		switch st {
		case asyncStarted:
			if time.Now().After(deadline) {
				return Err("internal", "Windows Hello did not answer.")
			}
			front.tick()
			time.Sleep(25 * time.Millisecond)
			continue
		case asyncCompleted:
			return nil
		case asyncCanceled:
			return Err("user_cancelled", "The person cancelled.")
		default:
			var code uint32
			info.call(vtAsyncErrorCode, uintptr(unsafe.Pointer(&code)))
			return hrError("Windows Hello", code)
		}
	}
}

// awaitObject waits and returns GetResults' interface pointer (the result object).
func awaitObject(op *comObj) (*comObj, error) {
	if err := await(op); err != nil {
		return nil, err
	}
	var res *comObj
	if hr := op.call(vtGetResults, uintptr(unsafe.Pointer(&res))); failed(hr) || res == nil {
		return nil, hrError("GetResults", hr)
	}
	return res, nil
}

func keyCredentialManager() (*comObj, error) {
	return factory("Windows.Security.Credentials.KeyCredentialManager", &iidKeyCredentialManagerStatics)
}

func toBuffer(data []byte) (*comObj, error) {
	cb, err := factory("Windows.Security.Cryptography.CryptographicBuffer", &iidCryptographicBufferStatics)
	if err != nil {
		return nil, err
	}
	defer cb.release()
	var buf *comObj
	var p uintptr
	if len(data) > 0 {
		p = uintptr(unsafe.Pointer(&data[0]))
	}
	if hr := cb.call(vtCreateFromByteArray, uintptr(len(data)), p, uintptr(unsafe.Pointer(&buf))); failed(hr) || buf == nil {
		return nil, hrError("CryptographicBuffer.CreateFromByteArray", hr)
	}
	return buf, nil
}

func fromBuffer(buf *comObj) ([]byte, error) {
	cb, err := factory("Windows.Security.Cryptography.CryptographicBuffer", &iidCryptographicBufferStatics)
	if err != nil {
		return nil, err
	}
	defer cb.release()
	var n uint32
	var p *byte
	if hr := cb.call(vtCopyToByteArray, uintptr(unsafe.Pointer(buf)), uintptr(unsafe.Pointer(&n)), uintptr(unsafe.Pointer(&p))); failed(hr) {
		return nil, hrError("CryptographicBuffer.CopyToByteArray", hr)
	}
	if p == nil {
		return []byte{}, nil
	}
	out := append([]byte{}, unsafe.Slice(p, n)...)
	zero(unsafe.Slice(p, n))
	procCoTaskMemFree.Call(uintptr(unsafe.Pointer(p)))
	return out, nil
}

// retrieval runs a RequestCreateAsync or OpenAsync and returns the credential, or the mapped status.
func retrieval(op *comObj) (*comObj, error) {
	res, err := awaitObject(op)
	if err != nil {
		return nil, err
	}
	defer res.release()
	var st uint32
	if hr := res.call(vtRetrievalStatus, uintptr(unsafe.Pointer(&st))); failed(hr) {
		return nil, hrError("KeyCredentialRetrievalResult.Status", hr)
	}
	if err := HelloStatusError(st); err != nil {
		return nil, err
	}
	var cred *comObj
	if hr := res.call(vtRetrievalCredential, uintptr(unsafe.Pointer(&cred))); failed(hr) || cred == nil {
		return nil, hrError("KeyCredentialRetrievalResult.Credential", hr)
	}
	return cred, nil
}

// WinHello is the person's Windows Hello key container (KeyCredentialManager).
type WinHello struct{}

func (WinHello) Supported() (bool, error) {
	var ok bool
	err := winrt(func() error {
		m, err := keyCredentialManager()
		if err != nil {
			return err
		}
		defer m.release()
		var op *comObj
		if hr := m.call(vtIsSupportedAsync, uintptr(unsafe.Pointer(&op))); failed(hr) || op == nil {
			return hrError("KeyCredentialManager.IsSupportedAsync", hr)
		}
		defer op.release()
		if err := await(op); err != nil {
			return err
		}
		var b uint8
		if hr := op.call(vtGetResults, uintptr(unsafe.Pointer(&b))); failed(hr) {
			return hrError("IsSupportedAsync.GetResults", hr)
		}
		ok = b != 0
		return nil
	})
	return ok, err
}

func withName(name string, fn func(m *comObj, h hstring) error) error {
	return winrt(func() error {
		m, err := keyCredentialManager()
		if err != nil {
			return err
		}
		defer m.release()
		h, err := newHString(name)
		if err != nil {
			return err
		}
		defer h.free()
		return fn(m, h)
	})
}

// Create makes a new Hello key (the Hello prompt). An existing key of the name is an error, never replaced.
func (WinHello) Create(name string) error {
	return withName(name, func(m *comObj, h hstring) error {
		var op *comObj
		if hr := m.call(vtRequestCreateAsync, uintptr(h), createFailIfExists, uintptr(unsafe.Pointer(&op))); failed(hr) || op == nil {
			return hrError("KeyCredentialManager.RequestCreateAsync", hr)
		}
		defer op.release()
		cred, err := retrieval(op)
		if err != nil {
			return err
		}
		cred.release()
		return nil
	})
}

func openCredential(m *comObj, h hstring) (*comObj, error) {
	var op *comObj
	if hr := m.call(vtOpenAsync, uintptr(h), uintptr(unsafe.Pointer(&op))); failed(hr) || op == nil {
		return nil, hrError("KeyCredentialManager.OpenAsync", hr)
	}
	defer op.release()
	return retrieval(op)
}

// Sign opens the key (no prompt) and signs data with it (the Hello prompt, every time).
func (WinHello) Sign(name string, data []byte) ([]byte, error) {
	var sig []byte
	err := withName(name, func(m *comObj, h hstring) error {
		cred, err := openCredential(m, h)
		if err != nil {
			return err
		}
		defer cred.release()
		buf, err := toBuffer(data)
		if err != nil {
			return err
		}
		defer buf.release()
		var op *comObj
		if hr := cred.call(vtRequestSignAsync, uintptr(unsafe.Pointer(buf)), uintptr(unsafe.Pointer(&op))); failed(hr) || op == nil {
			return hrError("KeyCredential.RequestSignAsync", hr)
		}
		defer op.release()
		res, err := awaitObject(op)
		if err != nil {
			return err
		}
		defer res.release()
		var st uint32
		if hr := res.call(vtOperationStatus, uintptr(unsafe.Pointer(&st))); failed(hr) {
			return hrError("KeyCredentialOperationResult.Status", hr)
		}
		if err := HelloStatusError(st); err != nil {
			return err
		}
		var out *comObj
		if hr := res.call(vtOperationResult, uintptr(unsafe.Pointer(&out))); failed(hr) || out == nil {
			return hrError("KeyCredentialOperationResult.Result", hr)
		}
		defer out.release()
		sig, err = fromBuffer(out)
		return err
	})
	return sig, err
}

// PublicKey is the key's public half, X.509 SubjectPublicKeyInfo DER (the measure command verifies signatures with it).
func (WinHello) PublicKey(name string) ([]byte, error) {
	var pub []byte
	err := withName(name, func(m *comObj, h hstring) error {
		cred, err := openCredential(m, h)
		if err != nil {
			return err
		}
		defer cred.release()
		var buf *comObj
		if hr := cred.call(vtRetrievePublicKey, uintptr(unsafe.Pointer(&buf))); failed(hr) || buf == nil {
			return hrError("KeyCredential.RetrievePublicKey", hr)
		}
		defer buf.release()
		pub, err = fromBuffer(buf)
		return err
	})
	return pub, err
}

// Delete removes the key (no prompt).
func (WinHello) Delete(name string) error {
	return withName(name, func(m *comObj, h hstring) error {
		var op *comObj
		if hr := m.call(vtDeleteAsync, uintptr(h), uintptr(unsafe.Pointer(&op))); failed(hr) || op == nil {
			return hrError("KeyCredentialManager.DeleteAsync", hr)
		}
		defer op.release()
		if err := await(op); err != nil {
			return err
		}
		if hr := op.call(vtGetResults); failed(hr) {
			return hrError("DeleteAsync.GetResults", hr)
		}
		return nil
	})
}

// NewHelloBackend is the release backend on Windows.
func NewHelloBackend() HelloBackend { return HelloBackend{Keys: WinHello{}} }
