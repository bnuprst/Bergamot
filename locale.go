package main

import "strings"

type localeStrings struct {
	pickWorkspaceTitle string
	pickFilesTitle     string
	filterMarkdown     string
	filterAllFiles     string
	exportAsPrefix     string
	unsavedTitle       string
	unsavedKeepOpen    string
	unsavedDiscard     string
	closeSaveFailed    string
	closeSaveTimeout   string
}

func normalizeLocale(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "uk":
		return "uk"
	case "pl":
		return "pl"
	default:
		return "en"
	}
}

func getLocaleStrings(locale string) localeStrings {
	switch normalizeLocale(locale) {
	case "uk":
		return localeStrings{
			pickWorkspaceTitle: "Додати робочу папку Markdown",
			pickFilesTitle:     "Відкрити файл Markdown",
			filterMarkdown:     "Файли Markdown (*.md, *.markdown, *.mdx)",
			filterAllFiles:     "Усі файли (*.*)",
			exportAsPrefix:     "Експортувати як ",
			unsavedTitle:       "Незбережені зміни",
			unsavedKeepOpen:    "Залишити відкритим",
			unsavedDiscard:     "Не зберігати й закрити",
			closeSaveFailed:    "Не вдалося зберегти зміни. Залишити Bergamot відкритим, щоб повторити спробу, чи закрити без збереження?",
			closeSaveTimeout:   "Збереження змін триває занадто довго. Залишити Bergamot відкритим, щоб повторити спробу, чи закрити без збереження?",
		}
	case "pl":
		return localeStrings{
			pickWorkspaceTitle: "Dodaj folder roboczy Markdown",
			pickFilesTitle:     "Otwórz plik Markdown",
			filterMarkdown:     "Pliki Markdown (*.md, *.markdown, *.mdx)",
			filterAllFiles:     "Wszystkie pliki (*.*)",
			exportAsPrefix:     "Eksportuj jako ",
			unsavedTitle:       "Niezapisane zmiany",
			unsavedKeepOpen:    "Pozostaw otwarte",
			unsavedDiscard:     "Odrzuć i zamknij",
			closeSaveFailed:    "Nie udało się zapisać zmian. Zostawić Bergamot otwarty, aby ponowić zapis, czy odrzucić zmiany i zamknąć?",
			closeSaveTimeout:   "Zapisywanie zmian trwało zbyt długo. Zostawić Bergamot otwarty, aby ponowić zapis, czy odrzucić zmiany i zamknąć?",
		}
	default:
		return localeStrings{
			pickWorkspaceTitle: "Add Markdown Workspace",
			pickFilesTitle:     "Open Markdown File",
			filterMarkdown:     "Markdown Files (*.md, *.markdown, *.mdx)",
			filterAllFiles:     "All Files (*.*)",
			exportAsPrefix:     "Export as ",
			unsavedTitle:       "Unsaved Changes",
			unsavedKeepOpen:    "Keep Open",
			unsavedDiscard:     "Discard & Close",
			closeSaveFailed:    closeSaveFailedMsg,
			closeSaveTimeout:   closeSaveTimeoutMsg,
		}
	}
}
