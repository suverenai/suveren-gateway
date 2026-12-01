package helper

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
)

// Windows Hello (DESIGN.md section 8.2, "Route B"): the unlock wrap key behind a Windows Hello key.
//
// Windows Hello keys (Windows.Security.Credentials.KeyCredentialManager) are RSA-2048 keys in the person's Hello
// container; every RequestSignAsync shows the Hello prompt (measured on Windows 11: the PIN at every call, never
// silent). Hello has no key agreement, so the helper keeps the wrap format of macOS (0x01, ECIES P-256, made by Node
// without a touch) and puts a small software P-256 agreement key behind Hello:
//
//	keyBlob = 0x01 || len(name) (1) || name || nonce (32) || gcmNonce (12) || AES-256-GCM(P-256 scalar) (32 + 16)
//	K       = HKDF-SHA256( HelloSign(name, nonce), salt = nonce, info = "suveren-hello-wrap-v1|" + name, 32 )
//	aad     = 0x01 || len(name) || name || nonce
//
// The scalar is opened only with K, and K only with a fresh Hello signature over the nonce, so every unwrap asks the
// person. This works only because RSA PKCS#1 v1.5 signatures are deterministic (the same key and data give the same
// bytes). CreateAgreementKey therefore signs twice and compares; a key whose two signatures differ is deleted and
// refused (`hello_not_deterministic`), so a wrap that could never open again is never made.
//
// What this does NOT give: a check key. Windows Hello keys are RSA and the chain's `platform` check is P-256; on
// Windows the computer's check key stays the password check key (gateway lib/password-check.ts), and the gateway lets a
// fresh unwrap with Hello stand in for typing the password (gateway lib/platform-checks.ts). Signing keys are refused.

const (
	helloBlobVersion = 0x01
	HelloBackendName = "windows-hello"
	helloKeyPrefix   = "suveren-unlock-"
	helloInfo        = "suveren-hello-wrap-v1|"
	helloNonceLen    = 32
)

// HelloKeys is the Windows Hello key container (hello_windows.go over KeyCredentialManager; tests use a fake).
// Create and Sign show the Hello prompt; Supported and Delete do not.
type HelloKeys interface {
	Supported() (bool, error)
	Create(name string) error
	Sign(name string, data []byte) ([]byte, error)
	Delete(name string) error
}

// HelloBackend holds the unlock wrap key behind Windows Hello. It has no check key (see above).
type HelloBackend struct{ Keys HelloKeys }

func (b HelloBackend) Capabilities() Capabilities {
	ok, err := b.Keys.Supported()
	if err != nil || !ok {
		return Capabilities{Backend: HelloBackendName, SecureHardware: false}
	}
	// Hello may be a PIN, a face or a finger; which one cannot be asked without a prompt. Reported as presence.
	return Capabilities{Backend: HelloBackendName, SecureHardware: true, Biometry: false, UserPresence: true}
}

func (b HelloBackend) CreateSigningKey(Policy) ([]byte, SigningKey, error) {
	return nil, nil, Err("no_biometry", "Windows Hello keys unlock only; this computer's check key is the password check key.")
}

func (b HelloBackend) OpenSigningKey([]byte, Prompt) (SigningKey, error) {
	return nil, Err("no_biometry", "Windows Hello keys unlock only; this computer's check key is the password check key.")
}

func helloKeyName() (string, error) {
	rnd := make([]byte, 16)
	if _, err := rand.Read(rnd); err != nil {
		return "", Err("internal", "No randomness.")
	}
	return helloKeyPrefix + hex.EncodeToString(rnd), nil
}

func helloWrapKey(sig, nonce []byte, name string) ([]byte, error) {
	k, err := hkdf.Key(sha256.New, sig, nonce, helloInfo+name, 32)
	if err != nil {
		return nil, Err("internal", "Key derivation failed.")
	}
	return k, nil
}

func zero(b []byte) {
	for i := range b {
		b[i] = 0
	}
}

// CreateAgreementKey makes a Hello key (one prompt), signs the nonce with it twice (two prompts) and refuses unless both
// signatures are the same bytes. Then it seals a fresh P-256 agreement key under the key derived from that signature.
func (b HelloBackend) CreateAgreementKey(p Policy) ([]byte, AgreementKey, error) {
	if p != PolicyUserPresence {
		return nil, nil, Err("no_biometry", "Windows Hello cannot require a fingerprint or face only.")
	}
	if c := b.Capabilities(); !c.SecureHardware {
		return nil, nil, Err("no_secure_hardware", "Windows Hello is not set up on this computer.")
	}
	name, err := helloKeyName()
	if err != nil {
		return nil, nil, err
	}
	nonce := make([]byte, helloNonceLen)
	if _, err := rand.Read(nonce); err != nil {
		return nil, nil, Err("internal", "No randomness.")
	}
	if err := b.Keys.Create(name); err != nil {
		return nil, nil, err
	}
	fail := func(e error) ([]byte, AgreementKey, error) {
		_ = b.Keys.Delete(name)
		return nil, nil, e
	}
	s1, err := b.Keys.Sign(name, nonce)
	if err != nil {
		return fail(err)
	}
	defer zero(s1)
	s2, err := b.Keys.Sign(name, nonce)
	if err != nil {
		return fail(err)
	}
	defer zero(s2)
	if len(s1) < 64 || !bytes.Equal(s1, s2) {
		return fail(Err("hello_not_deterministic", "Two Windows Hello signatures over the same data differ; an unlock wrap cannot be built on this key."))
	}
	k, err := helloWrapKey(s1, nonce, name)
	if err != nil {
		return fail(err)
	}
	defer zero(k)
	priv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return fail(Err("internal", "No randomness."))
	}
	head := append([]byte{helloBlobVersion, byte(len(name))}, name...)
	head = append(head, nonce...)
	gcmNonce := make([]byte, 12)
	if _, err := rand.Read(gcmNonce); err != nil {
		return fail(Err("internal", "No randomness."))
	}
	block, _ := aes.NewCipher(k)
	gcm, _ := cipher.NewGCM(block)
	scalar := priv.Bytes()
	defer zero(scalar)
	blob := append(append([]byte{}, head...), gcmNonce...)
	blob = gcm.Seal(blob, gcmNonce, scalar, head)
	return blob, helloAgreement{priv}, nil
}

type helloBlob struct {
	name     string
	nonce    []byte
	head     []byte
	gcmNonce []byte
	sealed   []byte
}

func parseHelloBlob(blob []byte) (helloBlob, bool) {
	if len(blob) < 2 || blob[0] != helloBlobVersion {
		return helloBlob{}, false
	}
	n := int(blob[1])
	if n != len(helloKeyPrefix)+32 || len(blob) != 2+n+helloNonceLen+12+32+16 {
		return helloBlob{}, false
	}
	name := string(blob[2 : 2+n])
	if name[:len(helloKeyPrefix)] != helloKeyPrefix || !isLowerHex(name[len(helloKeyPrefix):]) {
		return helloBlob{}, false
	}
	off := 2 + n
	return helloBlob{
		name:     name,
		nonce:    blob[off : off+helloNonceLen],
		head:     blob[:off+helloNonceLen],
		gcmNonce: blob[off+helloNonceLen : off+helloNonceLen+12],
		sealed:   blob[off+helloNonceLen+12:],
	}, true
}

// OpenAgreementKey asks Windows Hello once (the signature over the nonce) and opens the sealed agreement key with it.
// A refusal before the prompt when prompts are off (M3); a blob of another form is key_invalid; a signature that
// does not open the seal (another key, a damaged blob, a signature that changed) is unwrap_failed.
func (b HelloBackend) OpenAgreementKey(blob []byte, prompt Prompt) (AgreementKey, error) {
	if !prompt.InteractionAllowed {
		return nil, Err("interaction_required", "This needs the person; nothing was asked.")
	}
	hb, ok := parseHelloBlob(blob)
	if !ok {
		return nil, Err("key_invalid", "Bad key blob.")
	}
	sig, err := b.Keys.Sign(hb.name, hb.nonce)
	if err != nil {
		return nil, err
	}
	defer zero(sig)
	k, err := helloWrapKey(sig, hb.nonce, hb.name)
	if err != nil {
		return nil, err
	}
	defer zero(k)
	block, _ := aes.NewCipher(k)
	gcm, _ := cipher.NewGCM(block)
	scalar, err := gcm.Open(nil, hb.gcmNonce, hb.sealed, hb.head)
	if err != nil {
		return nil, Err("unwrap_failed", "The Windows Hello key does not open this wrap (another key, or damaged).")
	}
	defer zero(scalar)
	priv, err := ecdh.P256().NewPrivateKey(scalar)
	if err != nil {
		return nil, Err("key_invalid", "Bad key blob.")
	}
	return helloAgreement{priv}, nil
}

type helloAgreement struct{ k *ecdh.PrivateKey }

func (a helloAgreement) PublicKeyX963() []byte { return a.k.PublicKey().Bytes() }
func (a helloAgreement) SharedSecret(peer *ecdh.PublicKey) ([]byte, error) {
	s, err := a.k.ECDH(peer)
	if err != nil {
		return nil, Err("unwrap_failed", "Not a wrap this helper made.")
	}
	return s, nil
}

// HelloStatus is KeyCredentialStatus (Windows.Security.Credentials), mapped to the protocol's codes (DESIGN.md 3.4).
func HelloStatusError(status uint32) error {
	switch status {
	case 0:
		return nil
	case 2: // NotFound
		return Err("key_invalid", "The Windows Hello key is gone (another computer, or Hello was reset).")
	case 3: // UserCanceled
		return Err("user_cancelled", "The person cancelled.")
	case 4: // UserPrefersPassword
		return Err("user_cancelled", "The person chose the password instead.")
	case 5: // CredentialAlreadyExists
		return Err("internal", "A Windows Hello key of that name exists already.")
	case 6: // SecurityDeviceLocked
		return Err("biometry_locked", "Windows Hello is locked after too many attempts.")
	}
	return Err("auth_failed", "Windows Hello did not confirm the person.")
}
