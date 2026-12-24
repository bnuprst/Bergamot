package main

import "testing"

func TestNormalizeLocaleAndStrings(t *testing.T) {
	if got := normalizeLocale("uk"); got != "uk" {
		t.Fatalf("expected uk, got %q", got)
	}
	if got := normalizeLocale("PL"); got != "pl" {
		t.Fatalf("expected pl, got %q", got)
	}
	if got := normalizeLocale("fr"); got != "en" {
		t.Fatalf("expected fallback en, got %q", got)
	}

	for _, loc := range []string{"en", "uk", "pl"} {
		s := getLocaleStrings(loc)
		if s.pickWorkspaceTitle == "" || s.pickFilesTitle == "" || s.unsavedTitle == "" ||
			s.unsavedKeepOpen == "" || s.unsavedDiscard == "" || s.closeSaveFailed == "" || s.closeSaveTimeout == "" {
			t.Fatalf("expected non-empty localized strings for %q: %+v", loc, s)
		}
	}

	svc := newTestWorkspaceService()
	if svc.GetLocale() != "en" {
		t.Fatalf("expected default locale en, got %q", svc.GetLocale())
	}
	svc.SetLocale("uk")
	if svc.GetLocale() != "uk" {
		t.Fatalf("expected uk after SetLocale, got %q", svc.GetLocale())
	}
	svc.SetLocale("invalid")
	if svc.GetLocale() != "en" {
		t.Fatalf("expected fallback en for invalid locale, got %q", svc.GetLocale())
	}
}
