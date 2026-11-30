//go:build windows

package main

import "github.com/suverenai/suveren-gateway/packages/unlock-helper/windows/internal/helper"

// Windows Hello keys (KeyCredentialManager) hold the unlock wrap key (DESIGN.md section 8.2). No check key here.
func defaultBackend() helper.Backend { return helper.NewHelloBackend() }
