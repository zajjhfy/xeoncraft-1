import io
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from deploy import release


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root / "CHANGELOG.md"
        self.cargo = self.root / "Cargo.toml"
        self.cargo.write_bytes(b'[workspace.package]\nversion = "0.9.5"\n')

    def test_promote_and_extract(self):
        for newline in ("\r\n", "\n"):
            with self.subTest(newline=newline):
                notes = "### Новое\n\n- **Чат**\n* Звук"
                previous = "## [0.9.5]\n\nРанее\n"
                text = f"# История\n\n## [Unreleased]\n\n{notes}\n\n## [v0.9.6-rc.2]\n\n{previous}"
                self.path.write_bytes(text.replace("\n", newline).encode())
                action, updated = release.prepare_changelog(self.path, "0.9.6-rc.2", False)
                self.assertRegex(action, r"перенос .* -> \[0\.9\.6-rc\.2\] - \d{4}-\d{2}-\d{2}$")
                self.assertFalse(updated.startswith(b"\xef\xbb\xbf"))
                normalized = updated.decode().replace("\r\n", "\n")
                self.assertEqual(updated, normalized.replace("\n", newline).encode())
                self.assertIn("## [Unreleased]\n\n## [0.9.6-rc.2]", normalized)
                self.assertEqual(normalized.count("0.9.6-rc.2"), 1)
                self.assertTrue(normalized.endswith(previous))
                self.path.write_bytes(updated)
                self.assertEqual(release.release_notes(self.path, "0.9.6-rc.2", " "), notes)

    def test_prepared_section_wins_and_leaves_future_notes_intact(self):
        self.path.write_bytes(b"## [Unreleased]\n\nLater\n\n## [v1.0.0]\n\n- Now\n")
        action, updated = release.prepare_changelog(self.path, "1.0.0", False)
        self.assertIn("готовую секцию", action)
        self.assertIsNone(updated)
        self.assertEqual(release.release_notes(self.path, "1.0.0", ""), "- Now")

    def test_empty_and_hotfix(self):
        self.path.write_bytes(b"## [Unreleased]\n\n### Empty\n-\n\n## [1.0.0]\n\n")
        with self.assertRaisesRegex(ValueError, "--allow-empty-notes"):
            release.prepare_changelog(self.path, "1.0.0", False)
        action, updated = release.prepare_changelog(self.path, "1.0.0", True)
        self.assertIn("--allow-empty-notes", action)
        self.assertIsNone(updated)
        self.assertEqual(release.release_notes(self.path, "1.0.0", "\n"), "Xeoncraft v1.0.0 для Windows.")

    def invoke(self, *args):
        output = io.StringIO()
        with patch.object(release, "__file__", str(self.root / "deploy/release.py")), \
             patch("sys.argv", ["release.py", *args]), patch("sys.stdout", output):
            self.assertEqual(release.main(), 0)
        return output.getvalue()

    def test_dry_run_does_not_change_files_or_git(self):
        original = b"## [Unreleased]\n\n- Soon\n"
        self.path.write_bytes(original)
        before = self.cargo.read_bytes()
        with patch.object(release, "run") as run, patch.object(release, "find_cargo", return_value=("cargo", {})):
            run.return_value.stdout = "main"
            run.return_value.returncode = 1
            output = self.invoke("--dry-run", "--no-push", "v0.9.6")
            self.assertIn("CHANGELOG.md: перенос [Unreleased] -> [0.9.6]", output)
            self.assertEqual([call.args[0][1] for call in run.call_args_list], ["branch", "rev-parse"])
        self.assertEqual(self.path.read_bytes(), original)
        self.assertEqual(self.cargo.read_bytes(), before)

    def test_dry_run_prepared_and_hotfix(self):
        self.path.write_bytes(b"## [Unreleased]\n\n## [0.9.6]\n\n- Ready\n")
        with patch.object(release, "current_branch", return_value="main"), \
             patch.object(release, "find_cargo", return_value=("cargo", {})), \
             patch.object(release, "ensure_tag_free"):
            self.assertIn("готовую секцию [0.9.6]", self.invoke("0.9.6", "--dry-run"))
            self.assertIn("пропустить заметки", self.invoke("0.9.7", "--dry-run", "--allow-empty-notes"))

    def test_duplicate_sections_rejected(self):
        self.path.write_bytes(b"## [0.9.6]\n\nFirst\n\n## [v0.9.6]\n\nSecond\n")
        with self.assertRaisesRegex(ValueError, "повторная секция"):
            release.prepare_changelog(self.path, "0.9.6", False)

    def test_notes_file_priority_and_encoding(self):
        self.path.write_bytes("## [0.9.5]\r\n\r\n### Чат\r\n\r\n- Текст\r\n\r\n## [0.9.4]\r\n- Old".encode())
        target = self.root / "release-notes.md"
        for override, expected in [(" ", "### Чат\n\n- Текст"), ("\nВручную\r\n- Тест\n", "Вручную\n- Тест")]:
            with patch.dict(os.environ, RELEASE_NOTES=override):
                self.invoke("v0.9.5", "--write-notes", str(target))
                self.assertEqual(target.read_bytes(), expected.encode())
