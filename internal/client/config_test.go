package client

import (
    "os"
    "path/filepath"
    "testing"
)

func TestSaveLoadPrivate(t *testing.T) {
    dir := t.TempDir(); t.Setenv("AGY_ROTATE_CLIENT_DIR", dir)
    want := Config{Server: "https://example.test/", MachineID: "m1", Name: "laptop"}
    if err := Save(want, "agy_machine_token"); err != nil { t.Fatal(err) }
    got, token, err := Load(); if err != nil { t.Fatal(err) }
    if got.Server != "https://example.test" || got.MachineID != want.MachineID || got.Name != want.Name || token != "agy_machine_token" { t.Fatalf("got %#v %q", got, token) }
    for _, p := range []string{filepath.Join(dir, "config.json"), filepath.Join(dir, "machine.token")} {
        st, err := os.Stat(p); if err != nil { t.Fatal(err) }
        if st.Mode().Perm() != 0o600 { t.Fatalf("%s mode %o", p, st.Mode().Perm()) }
    }
}
