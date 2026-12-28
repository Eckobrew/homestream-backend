package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"github.com/sonroyaalmerol/go-smb-server/smb/auth"
	"github.com/sonroyaalmerol/go-smb-server/smb/vfs"
)

func TestAuthenticatedViewsAreScopedToUsername(t *testing.T) {
	dir := t.TempDir()
	config := filepath.Join(dir, "accounts.json")
	accounts := []account{{"alice-profile", "alice", "secret-a"}, {"bob-profile", "bob", "secret-b"}}
	raw, _ := json.Marshal(accounts)
	if err := os.WriteFile(config, raw, 0600); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(`CREATE TABLE documents(kind TEXT,value TEXT); INSERT INTO documents VALUES('profiles','[{"id":"alice-profile"},{"id":"bob-profile"}]')`); err != nil {
		t.Fatal(err)
	}
	p := &pilot{config: config, db: db, cached: map[string]snapshot{}, loadFn: func(_ *pilot, _ context.Context, id, name string) (snapshot, error) {
		return snapshot{dirs: map[string][]vfs.FileInfo{"": {{Name: name, IsDir: true}}}, files: map[string]entry{}}, nil
	}}
	for _, name := range []string{"alice", "bob", "ALICE"} {
		view, err := p.view(auth.WithIdentity(context.Background(), &auth.Identity{Username: name}))
		if err != nil {
			t.Fatal(err)
		}
		want := "alice"
		if name == "bob" {
			want = "bob"
		}
		if len(view.dirs[""]) != 1 || view.dirs[""][0].Name != want {
			t.Fatalf("%s saw %+v", name, view.dirs[""])
		}
	}
	if _, err := p.view(context.Background()); err != fs.ErrPermission {
		t.Fatalf("missing identity: %v", err)
	}
	guestCtx := auth.WithIdentity(context.Background(), &auth.Identity{Username: "guest"})
	view, err := p.view(guestCtx)
	if err != nil || len(view.dirs[""]) != 0 {
		t.Fatalf("guest access without opt-in: %+v %v", view, err)
	}
	p.allowGuest = true
	view, err = p.view(guestCtx)
	if err != nil || len(view.dirs[""]) != 2 {
		t.Fatalf("explicit guest access: %+v %v", view, err)
	}
	// Removing an account takes effect even when a cached directory remains.
	raw, _ = json.Marshal(accounts[1:])
	if err := os.WriteFile(config, raw, 0600); err != nil {
		t.Fatal(err)
	}
	view, err = p.view(auth.WithIdentity(context.Background(), &auth.Identity{Username: "alice"}))
	if err != nil || len(view.dirs[""]) != 0 {
		t.Fatalf("removed account still visible: %+v %v", view, err)
	}
}

func TestRejectAmbiguousAccountNames(t *testing.T) {
	config := filepath.Join(t.TempDir(), "accounts.json")
	for _, name := range []string{"", "..", " alice ", "a/b", "a\\b"} {
		raw, _ := json.Marshal([]account{{"p", name, "secret"}})
		if err := os.WriteFile(config, raw, 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := (&pilot{config: config}).accounts(); err == nil {
			t.Errorf("accepted username %q", name)
		}
	}
}
