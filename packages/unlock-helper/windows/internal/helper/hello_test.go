package helper

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"testing"
)

// fakeHello stands in for KeyCredentialManager: a "signature" is an HMAC under a per-key secret (deterministic, like
// RSA PKCS#1 v1.5), or random bytes when random is set. Every Create and Sign is counted as one prompt.
type fakeHello struct {
	supported bool
	random    bool
	keys      map[string][]byte
	prompts   int
	signErr   error
	deleted   []string
}

func newFake() *fakeHello { return &fakeHello{supported: true, keys: map[string][]byte{}} }

func (f *fakeHello) Supported() (bool, error) { return f.supported, nil }
func (f *fakeHello) Create(name string) error {
	f.prompts++
	s := make([]byte, 32)
	rand.Read(s)
	f.keys[name] = s
	return nil
}
func (f *fakeHello) Sign(name string, data []byte) ([]byte, error) {
	k, ok := f.keys[name]
	if !ok {
		return nil, HelloStatusError(2)
	}
	f.prompts++
	if f.signErr != nil {
		return nil, f.signErr
	}
	if f.random {
		b := make([]byte, 256)
		rand.Read(b)
		return b, nil
	}
	m := hmac.New(sha256.New, k)
	m.Write(data)
	return bytes.Repeat(m.Sum(nil), 8), nil // 256 bytes, like RSA-2048
}
func (f *fakeHello) Delete(name string) error {
	delete(f.keys, name)
	f.deleted = append(f.deleted, name)
	return nil
}

func code(err error) string {
	if e, ok := err.(*Error); ok {
		return e.Code
	}
	return ""
}

func TestHelloWrapRoundTrip(t *testing.T) {
	f := newFake()
	b := HelloBackend{Keys: f}
	if c := b.Capabilities(); c.Backend != HelloBackendName || !c.SecureHardware || c.Biometry || !c.UserPresence {
		t.Fatalf("capabilities: %+v", c)
	}
	blob, key, err := b.CreateAgreementKey(PolicyUserPresence)
	if err != nil {
		t.Fatal(err)
	}
	if f.prompts != 3 {
		t.Fatalf("create should prompt 3 times (create, sign, sign), got %d", f.prompts)
	}
	vk := make([]byte, 32)
	rand.Read(vk)
	wrapped, err := Wrap(vk, key.PublicKeyX963(), "aad")
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		before := f.prompts
		k, err := b.OpenAgreementKey(blob, Prompt{InteractionAllowed: true})
		if err != nil {
			t.Fatal(err)
		}
		if f.prompts != before+1 {
			t.Fatalf("every unwrap must prompt once")
		}
		got, err := Unwrap(wrapped, k, "aad")
		if err != nil || !bytes.Equal(got, vk) {
			t.Fatalf("unwrap: %v", err)
		}
	}
	// the wrong account (aad) does not open
	k, _ := b.OpenAgreementKey(blob, Prompt{InteractionAllowed: true})
	if _, err := Unwrap(wrapped, k, "other"); code(err) != "unwrap_failed" {
		t.Fatalf("other aad: %v", err)
	}
}

func TestHelloRefusesNonDeterministicSignatures(t *testing.T) {
	f := newFake()
	f.random = true
	_, _, err := HelloBackend{Keys: f}.CreateAgreementKey(PolicyUserPresence)
	if code(err) != "hello_not_deterministic" {
		t.Fatalf("want hello_not_deterministic, got %v", err)
	}
	if len(f.keys) != 0 || len(f.deleted) != 1 {
		t.Fatalf("the key must be deleted: %v", f.keys)
	}
}

func TestHelloNoPromptWhenPromptsOff(t *testing.T) {
	f := newFake()
	b := HelloBackend{Keys: f}
	blob, _, _ := b.CreateAgreementKey(PolicyUserPresence)
	before := f.prompts
	if _, err := b.OpenAgreementKey(blob, Prompt{InteractionAllowed: false}); code(err) != "interaction_required" {
		t.Fatalf("got %v", err)
	}
	if f.prompts != before {
		t.Fatalf("asked although prompts are off")
	}
}

func TestHelloCancelAndErrorsMap(t *testing.T) {
	f := newFake()
	b := HelloBackend{Keys: f}
	blob, _, _ := b.CreateAgreementKey(PolicyUserPresence)
	f.signErr = HelloStatusError(3)
	if _, err := b.OpenAgreementKey(blob, Prompt{InteractionAllowed: true}); code(err) != "user_cancelled" {
		t.Fatalf("cancel: %v", err)
	}
	f.signErr = nil
	for st, want := range map[uint32]string{0: "", 1: "auth_failed", 2: "key_invalid", 3: "user_cancelled", 4: "user_cancelled", 6: "biometry_locked"} {
		if got := code(HelloStatusError(st)); got != want {
			t.Fatalf("status %d: %q want %q", st, got, want)
		}
	}
	// a damaged blob is key_invalid before any prompt; a changed seal is unwrap_failed after the prompt
	before := f.prompts
	if _, err := b.OpenAgreementKey(blob[:len(blob)-1], Prompt{InteractionAllowed: true}); code(err) != "key_invalid" {
		t.Fatalf("short blob: %v", err)
	}
	if f.prompts != before {
		t.Fatalf("a damaged blob must not prompt")
	}
	bad := append([]byte{}, blob...)
	bad[len(bad)-1] ^= 1
	if _, err := b.OpenAgreementKey(bad, Prompt{InteractionAllowed: true}); code(err) != "unwrap_failed" {
		t.Fatalf("tampered: %v", err)
	}
	// the key gone (Hello reset, another computer): key_invalid
	for n := range f.keys {
		delete(f.keys, n)
	}
	if _, err := b.OpenAgreementKey(blob, Prompt{InteractionAllowed: true}); code(err) != "key_invalid" {
		t.Fatalf("gone: %v", err)
	}
}

func TestHelloRefusesWhatItCannotHonour(t *testing.T) {
	f := newFake()
	b := HelloBackend{Keys: f}
	if _, _, err := b.CreateAgreementKey(PolicyBiometryCurrentSet); code(err) != "no_biometry" {
		t.Fatalf("biometry policy: %v", err)
	}
	if _, _, err := b.CreateSigningKey(PolicyBiometryCurrentSet); code(err) != "no_biometry" {
		t.Fatalf("check key: %v", err)
	}
	if _, err := b.OpenSigningKey([]byte("x"), Prompt{InteractionAllowed: true}); code(err) != "no_biometry" {
		t.Fatalf("check sign: %v", err)
	}
	f.supported = false
	if c := b.Capabilities(); c.SecureHardware {
		t.Fatalf("no Hello must say no secure hardware")
	}
	if _, _, err := b.CreateAgreementKey(PolicyUserPresence); code(err) != "no_secure_hardware" {
		t.Fatalf("unsupported: %v", err)
	}
	if f.prompts != 0 {
		t.Fatalf("nothing may prompt here")
	}
}

func TestHelloHandlerOps(t *testing.T) {
	f := newFake()
	h := &Handler{Backend: HelloBackend{Keys: f}, InteractionAllowed: true}
	hello := h.Handle(map[string]any{"id": 1, "op": "hello"})
	if hello["backend"] != "windows-hello" || hello["secureHardware"] != true || hello["biometry"] != false {
		t.Fatalf("hello: %v", hello)
	}
	c := h.Handle(map[string]any{"id": 2, "op": "wrap.create", "policy": "user-presence"})
	if c["ok"] != true {
		t.Fatalf("wrap.create: %v", c)
	}
	pub, _ := B64Decode(c["publicKey"].(string))
	vk := make([]byte, 32)
	rand.Read(vk)
	w, _ := Wrap(vk, pub, "a")
	u := h.Handle(map[string]any{"id": 3, "op": "unwrap", "keyBlob": c["keyBlob"], "wrapped": B64Encode(w), "aad": "a"})
	got, _ := B64Decode(u["vaultKey"].(string))
	if u["ok"] != true || !bytes.Equal(got, vk) {
		t.Fatalf("unwrap: %v", u)
	}
	cc := h.Handle(map[string]any{"id": 4, "op": "check.create", "policy": "biometry-current-set"})
	if cc["ok"] != false {
		t.Fatalf("check.create must be refused: %v", cc)
	}
}
