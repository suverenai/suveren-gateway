//go:build !(debug && windows)

package main

// The measure command exists only in DEBUG builds for Windows (measure_windows.go). A release helper has no such command.
func runMeasure([]string) int {
	logf("usage: suveren-unlock-helper serve")
	return 64
}
