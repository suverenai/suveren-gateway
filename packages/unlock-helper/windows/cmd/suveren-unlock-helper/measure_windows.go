//go:build debug && windows

package main

import (
	"bytes"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"os"
	"time"

	"github.com/suverenai/suveren-gateway/packages/unlock-helper/windows/internal/helper"
)

// measure (DEBUG builds only): checks Windows Hello keys on a real Windows machine, step by step, with ONE exe.
// It makes its own throw-away Hello key (and deletes it), touches no gateway data, and prints what happened.
// Each ">>> PROMPT" line means Windows Hello should ask now; "ms" shows how long the step took (a step that did not
// ask the person usually takes well under a second).
func runMeasure(args []string) int {
	skipWrap := len(args) > 0 && args[0] == "--no-wrap"
	h := helper.WinHello{}
	results := map[string]any{}
	step := func(label string, prompt string, fn func() (any, error)) (any, error) {
		if prompt != "" {
			fmt.Printf(">>> PROMPT expected: %s\n", prompt)
		}
		t := time.Now()
		v, err := fn()
		ms := time.Since(t).Milliseconds()
		if err != nil {
			fmt.Printf("%-34s ERROR %v (%d ms)\n", label, err, ms)
		} else {
			fmt.Printf("%-34s %v (%d ms)\n", label, v, ms)
		}
		results[label+"_ms"] = ms
		if prompt != "" {
			results[label+"_front"] = helper.LastFront // front | already | flashed | not_found
		}
		return v, err
	}
	fmt.Println("Suveren unlock helper: Windows Hello measurement (debug build). Nothing of a gateway is touched.")

	sup, err := step("supported", "", func() (any, error) { return h.Supported() })
	results["supported"] = sup
	if err != nil || sup != true {
		fmt.Println("Windows Hello is not usable here (set up a PIN in Settings > Accounts > Sign-in options). Stopping.")
		return summary(results, 1)
	}
	rnd := make([]byte, 8)
	rand.Read(rnd)
	name := fmt.Sprintf("suveren-measure-%x", rnd)
	nonce := make([]byte, 32)
	rand.Read(nonce)

	if _, err := step("create", "Windows Hello to create a key", func() (any, error) { return "ok", h.Create(name) }); err != nil {
		results["create"] = err.Error()
		return summary(results, 1)
	}
	results["create"] = "ok"
	defer h.Delete(name)

	var s1, s2 []byte
	if _, err := step("sign #1", "Windows Hello (PIN / face / finger)", func() (any, error) {
		var e error
		s1, e = h.Sign(name, nonce)
		return fmt.Sprintf("%d bytes", len(s1)), e
	}); err != nil {
		results["sign1"] = err.Error()
		return summary(results, 1)
	}
	if _, err := step("sign #2", "Windows Hello AGAIN (same data)", func() (any, error) {
		var e error
		s2, e = h.Sign(name, nonce)
		return fmt.Sprintf("%d bytes", len(s2)), e
	}); err != nil {
		results["sign2"] = err.Error()
		return summary(results, 1)
	}
	same := bytes.Equal(s1, s2)
	results["same_result"] = same
	results["signature_length"] = len(s1)
	fmt.Printf("%-34s %v\n", "same result (deterministic)", same)
	fmt.Printf("%-34s %d\n", "signature length (bytes)", len(s1))

	if pubDer, err := h.PublicKey(name); err == nil {
		pub, perr := x509.ParsePKIXPublicKey(pubDer)
		rk, ok := pub.(*rsa.PublicKey)
		if perr != nil || !ok {
			fmt.Printf("%-34s not RSA (%T)\n", "public key", pub)
			results["public_key"] = fmt.Sprintf("%T", pub)
		} else {
			d := sha256.Sum256(nonce)
			v := rsa.VerifyPKCS1v15(rk, crypto.SHA256, d[:], s1) == nil
			fmt.Printf("%-34s RSA-%d, PKCS#1 v1.5 SHA-256 verifies: %v\n", "public key", rk.N.BitLen(), v)
			results["public_key"] = fmt.Sprintf("RSA-%d", rk.N.BitLen())
			results["pkcs1v15_sha256_verifies"] = v
		}
	} else {
		fmt.Printf("%-34s ERROR %v\n", "public key", err)
	}

	s3, err := step("open existing + sign #3", "Windows Hello again", func() (any, error) {
		s, e := h.Sign(name, nonce)
		return fmt.Sprintf("%d bytes", len(s)), e
	})
	results["open_existing_sign"] = err == nil
	_ = s3

	_, err = step("sign #4 (press CANCEL)", "Windows Hello: this time press CANCEL", func() (any, error) {
		s, e := h.Sign(name, nonce)
		return fmt.Sprintf("%d bytes (not cancelled)", len(s)), e
	})
	results["cancel_maps_to"] = codeOf(err)

	_, err = step("delete", "", func() (any, error) { return "ok", h.Delete(name) })
	results["delete"] = err == nil
	_, err = step("sign after delete (no prompt)", "", func() (any, error) {
		s, e := h.Sign(name, nonce)
		return fmt.Sprintf("%d bytes (key still there!)", len(s)), e
	})
	results["after_delete_maps_to"] = codeOf(err)

	if !skipWrap {
		fmt.Println()
		fmt.Println("Unlock wrap through the helper's own code (what the gateway does when Windows Hello unlock is turned on):")
		hd := &helper.Handler{Backend: helper.NewHelloBackend(), InteractionAllowed: true}
		var created map[string]any
		step("wrap.create (3 prompts)", "Windows Hello THREE times: create, then sign twice", func() (any, error) {
			created = hd.Handle(map[string]any{"id": 1, "op": "wrap.create", "policy": "user-presence"})
			if created["ok"] != true {
				return nil, fmt.Errorf("%v", created["error"])
			}
			return "ok", nil
		})
		results["wrap_create"] = created["ok"] == true
		if created["ok"] == true {
			blob, _ := helper.B64Decode(created["keyBlob"].(string))
			pub, _ := helper.B64Decode(created["publicKey"].(string))
			vk := make([]byte, 32)
			rand.Read(vk)
			wrapped, _ := helper.Wrap(vk, pub, "measure|account")
			var back map[string]any
			step("unwrap (1 prompt)", "Windows Hello once", func() (any, error) {
				back = hd.Handle(map[string]any{"id": 2, "op": "unwrap", "keyBlob": created["keyBlob"], "wrapped": helper.B64Encode(wrapped), "aad": "measure|account"})
				if back["ok"] != true {
					return nil, fmt.Errorf("%v", back["error"])
				}
				got, _ := helper.B64Decode(back["vaultKey"].(string))
				return fmt.Sprintf("vault key back and equal: %v", bytes.Equal(got, vk)), nil
			})
			if back["ok"] == true {
				got, _ := helper.B64Decode(back["vaultKey"].(string))
				results["wrap_roundtrip"] = bytes.Equal(got, vk)
			} else {
				results["wrap_roundtrip"] = false
			}
			if n := int(blob[1]); len(blob) > 2+n {
				_ = h.Delete(string(blob[2 : 2+n]))
			}
		}
	}
	return summary(results, 0)
}

func codeOf(err error) string {
	if err == nil {
		return "(no error)"
	}
	if e, ok := err.(*helper.Error); ok {
		return e.Code
	}
	return err.Error()
}

func summary(r map[string]any, code int) int {
	b, _ := json.Marshal(r)
	fmt.Println()
	fmt.Println("SUMMARY " + string(b))
	fmt.Fprintln(os.Stderr, "Done. Please send the whole output above (it contains no key or PIN).")
	return code
}
