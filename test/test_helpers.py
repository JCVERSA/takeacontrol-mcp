"""Tests des helpers root Python (scripts/nebula-mcp-approve, nebula-mcp-systemctl).

Aucun accès root ni au vrai /etc requis : les constantes de chemins des modules
sont réassignées vers un répertoire temporaire, et subprocess.run est simulé
pour le helper systemctl.
"""
import importlib.machinery
import importlib.util
import json
import pathlib
import sys
import tempfile
import time
import types
import unittest
import uuid
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parent.parent


def load_module(name, filename):
    loader = importlib.machinery.SourceFileLoader(name, str(ROOT / 'scripts' / filename))
    spec = importlib.util.spec_from_loader(name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


approve = load_module('nebula_mcp_approve', 'nebula-mcp-approve')
systemctl = load_module('nebula_mcp_systemctl', 'nebula-mcp-systemctl')


class ApproveValidateTargetTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = pathlib.Path(self.tmp.name)
        self.root = base / 'allowed'
        self.outside = base / 'outside'
        self.root.mkdir()
        self.outside.mkdir()
        (self.outside / 'secret.txt').write_text('secret', encoding='utf-8')
        self.roots_file = base / 'allowed-paths'
        self.roots_file.write_text(f'{self.root}\n', encoding='utf-8')
        self.pending = base / 'approvals'
        self.pending.mkdir()
        patches = [
            mock.patch.object(approve, 'ROOTS_FILE', self.roots_file),
            mock.patch.object(approve, 'PENDING', self.pending),
            mock.patch.object(approve, 'BACKUPS', base / 'backups'),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        self.addCleanup(self.tmp.cleanup)

    def test_new_file_inside_root_accepted(self):
        target = self.root / 'new.txt'
        self.assertEqual(approve.validate_target(str(target), must_exist=False), target)

    def test_env_variants_rejected(self):
        # Parité avec isSensitivePath() côté JS (test/security.test.js).
        for name in ('.env', '.env.staging', '.envrc', 'prod.env'):
            with self.subTest(name=name), self.assertRaises(SystemExit):
                approve.validate_target(str(self.root / name), must_exist=False)

    def test_sensitive_segments_rejected(self):
        # Parité avec hasBlockedSegment() côté JS survivant : segments exacts + gcloud.
        for relative in ('secrets/token.txt', 'secrets', '.aws/credentials',
                         '.config/gcloud/config.json'):
            with self.subTest(relative=relative), self.assertRaises(SystemExit):
                approve.validate_target(str(self.root / relative), must_exist=False)

    def test_lookalike_segments_accepted(self):
        backup_dir = self.root / 'secrets-backup'
        backup_dir.mkdir()
        target = backup_dir / 'file.txt'
        self.assertEqual(approve.validate_target(str(target), must_exist=False), target)
        pem_backup = self.root / 'cert.pem.backup'
        self.assertEqual(approve.validate_target(str(pem_backup), must_exist=False), pem_backup)

    def test_outside_root_rejected(self):
        with self.assertRaises(SystemExit):
            approve.validate_target(str(self.outside / 'secret.txt'), must_exist=False)

    def test_symlink_escape_rejected(self):
        (self.root / 'escape').symlink_to(self.outside, target_is_directory=True)
        with self.assertRaises(SystemExit):
            approve.validate_target(str(self.root / 'escape' / 'secret.txt'), must_exist=False)

    def _write_request(self, expires_at_ms):
        identifier = str(uuid.uuid4())
        payload = {
            'id': identifier,
            'operation': 'write',
            'path': str(self.root / 'new.txt'),
            'content': 'hello',
            'reason': 'test',
            'expiresAt': expires_at_ms,
        }
        (self.pending / f'{identifier}.json').write_text(json.dumps(payload), encoding='utf-8')
        return identifier

    def test_expired_request_rejected(self):
        identifier = self._write_request(int(time.time() * 1000) - 1000)
        with self.assertRaises(SystemExit):
            approve.load_request(identifier)

    def test_valid_request_loads(self):
        identifier = self._write_request(int(time.time() * 1000) + 60_000)
        item = approve.load_request(identifier)
        self.assertEqual(item['operation'], 'write')
        self.assertEqual(item['_file'].name, f'{identifier}.json')

    def test_invalid_identifier_rejected(self):
        with self.assertRaises(SystemExit):
            approve.load_request('../etc/passwd')


class SystemctlHelperTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        allow = pathlib.Path(self.tmp.name) / 'services.allow'
        allow.write_text('svc-a.service\n#comment\n\n', encoding='utf-8')
        patch = mock.patch.object(systemctl, 'ALLOW_FILE', allow)
        patch.start()
        self.addCleanup(patch.stop)
        self.addCleanup(self.tmp.cleanup)

    def _run_main(self, argv):
        result = types.SimpleNamespace(returncode=0, stdout='ok', stderr='')
        with mock.patch.object(sys, 'argv', argv), \
                mock.patch.object(systemctl.subprocess, 'run', return_value=result) as run:
            systemctl.main()
        return run

    def test_allowed_status_is_forwarded(self):
        run = self._run_main(['nebula-mcp-systemctl', 'status', 'svc-a.service'])
        command = run.call_args[0][0]
        self.assertEqual(command, ['/usr/bin/systemctl', 'status', '--no-pager', '--full', 'svc-a.service'])

    def test_non_allowlisted_unit_rejected_before_running(self):
        result = types.SimpleNamespace(returncode=0, stdout='', stderr='')
        with mock.patch.object(sys, 'argv', ['nebula-mcp-systemctl', 'start', 'evil.service']), \
                mock.patch.object(systemctl.subprocess, 'run', return_value=result) as run, \
                self.assertRaises(SystemExit) as ctx:
            systemctl.main()
        self.assertEqual(ctx.exception.code, 2)
        run.assert_not_called()

    def test_invalid_action_rejected(self):
        with mock.patch.object(sys, 'argv', ['nebula-mcp-systemctl', 'reload', 'svc-a.service']), \
                self.assertRaises(SystemExit):
            systemctl.main()


if __name__ == '__main__':
    unittest.main()
