"""Tests des helpers root Python (scripts/nebula-mcp-approve, nebula-mcp-systemctl).

Aucun accès root ni au vrai /etc requis : les constantes de chemins des modules
sont réassignées vers un répertoire temporaire, et subprocess.run est simulé
pour le helper systemctl.
"""
import importlib.machinery
import importlib.util
import json
import os
import pathlib
import shutil
import subprocess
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
docker_helper = load_module('nebula_mcp_docker', 'nebula-mcp-docker')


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

    def test_list_items_hides_expired_requests(self):
        valid = self._write_request(int(time.time() * 1000) + 60_000)
        expired = self._write_request(int(time.time() * 1000) - 1000)
        import io
        from contextlib import redirect_stdout

        output = io.StringIO()
        with redirect_stdout(output):
            approve.list_items()
        self.assertIn(valid, output.getvalue())
        self.assertNotIn(expired, output.getvalue())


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


class DockerHelperTest(unittest.TestCase):
    def test_fixed_command_ignores_caller_arguments(self):
        result = types.SimpleNamespace(returncode=0, stdout='conteneur ok', stderr='')
        with mock.patch.object(sys, 'argv', ['nebula-mcp-docker', 'rm', '-rf', '/']), \
                mock.patch.object(docker_helper.subprocess, 'run', return_value=result) as run:
            code = docker_helper.main()
        self.assertEqual(code, 0)
        command = run.call_args[0][0]
        self.assertEqual(command[:3], ['/usr/bin/docker', 'ps', '--no-trunc'])

    def test_nonzero_exit_code_is_propagated(self):
        result = types.SimpleNamespace(returncode=1, stdout='', stderr='permission denied')
        with mock.patch.object(docker_helper.subprocess, 'run', return_value=result):
            self.assertEqual(docker_helper.main(), 1)

    def test_missing_docker_binary_reported(self):
        with mock.patch.object(docker_helper.subprocess, 'run', side_effect=FileNotFoundError):
            self.assertEqual(docker_helper.main(), 1)


class ApproveCloneLayoutTest(unittest.TestCase):
    """Mode clone/superviseur : executable depuis le depot, sans root.

    Le .env a la racine du clone bascule les chemins vers data/ (comme
    manage.sh) ; hors clone, la disposition systemd exige toujours sudo.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = pathlib.Path(self.tmp.name)
        self.repo = base / 'repo'
        (self.repo / 'scripts').mkdir(parents=True)
        shutil.copy2(ROOT / 'scripts' / 'nebula-mcp-approve',
                     self.repo / 'scripts' / 'nebula-mcp-approve')
        (self.repo / '.env').write_text('MCP_PUBLIC_HOST=mcp.example.com\n', encoding='utf-8')
        self.pending = self.repo / 'data' / 'approvals'
        self.pending.mkdir(parents=True)
        root = base / 'allowed'
        root.mkdir()
        (self.repo / 'data' / 'allowed-paths').write_text(f'{root}\n', encoding='utf-8')
        self.request_id = str(uuid.uuid4())
        (self.pending / f'{self.request_id}.json').write_text(json.dumps({
            'id': self.request_id,
            'operation': 'remove',
            'path': str(root / 'test.txt'),
            'reason': 'test clone',
            'expiresAt': int(time.time() * 1000) + 3_600_000,
        }), encoding='utf-8')

    def tearDown(self):
        self.tmp.cleanup()

    def run_approve(self, script, *args, env_extra=None):
        env = dict(os.environ)
        if env_extra:
            env.update(env_extra)
        return subprocess.run(
            [sys.executable, str(script), *args],
            stdin=subprocess.DEVNULL, env=env,
            capture_output=True, text=True, timeout=30,
        )

    def test_clone_list_and_reject_without_root(self):
        script = self.repo / 'scripts' / 'nebula-mcp-approve'
        listed = self.run_approve(script, 'list')
        self.assertEqual(listed.returncode, 0, listed.stderr)
        self.assertIn(self.request_id, listed.stdout)
        rejected = self.run_approve(script, 'reject', self.request_id)
        self.assertEqual(rejected.returncode, 0, rejected.stderr)
        self.assertTrue((self.pending / 'processed' / f'{self.request_id}.json').exists())
        audit = self.repo / 'data' / 'approvals.log'
        self.assertTrue(audit.exists(), 'le rejet doit etre journalise dans approvals.log')
        audit_text = audit.read_text(encoding='utf-8')
        self.assertIn(self.request_id, audit_text)
        self.assertIn('demande rejetee', audit_text)

    @unittest.skipUnless(hasattr(os, 'geteuid') and os.geteuid() != 0, 'uniquement hors root')
    def test_systemd_layout_still_requires_root(self):
        bindir = pathlib.Path(self.tmp.name) / 'bin'
        bindir.mkdir()
        script = bindir / 'nebula-mcp-approve'
        shutil.copy2(ROOT / 'scripts' / 'nebula-mcp-approve', script)
        result = self.run_approve(script, 'list')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('sudo', result.stderr)


    def test_approve_tolerates_missing_configured_root(self):
        # Reproduit le sandbox : allowed-paths contient une racine absente
        # (/var/www) en plus de la vraie racine du test. Avant le correctif,
        # roots() plantait en traceback sur resolve(strict=True).
        roots_file = self.repo / 'data' / 'allowed-paths'
        roots_file.write_text(roots_file.read_text(encoding='utf-8') + '\n/var/www\n', encoding='utf-8')
        # La demande de test est un retrait : la cible doit exister pour
        # passer validate_target (comme /srv dans le cas reel).
        request = json.loads((self.pending / f'{self.request_id}.json').read_text(encoding='utf-8'))
        pathlib.Path(request['path']).write_text('contenu de test', encoding='utf-8')
        script = self.repo / 'scripts' / 'nebula-mcp-approve'
        # stdin sur DEVNULL : la validation du chemin doit passer, puis
        # refus explicite « validation interactive obligatoire ».
        result = self.run_approve(script, 'approve', self.request_id)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('validation interactive obligatoire', result.stderr)
        self.assertNotIn('Traceback', result.stderr)


    @unittest.skipUnless(hasattr(os, 'geteuid') and os.geteuid() != 0, 'uniquement hors root')
    def test_approve_readonly_parent_is_clean_error(self):
        # Reproduit /srv non inscriptible : erreur explicite avant la
        # confirmation interactive, jamais de traceback.
        request = json.loads((self.pending / f'{self.request_id}.json').read_text(encoding='utf-8'))
        target = pathlib.Path(request['path'])
        target.write_text('contenu de test', encoding='utf-8')
        target.parent.chmod(0o555)
        try:
            result = self.run_approve(self.repo / 'scripts' / 'nebula-mcp-approve', 'approve', self.request_id)
        finally:
            target.parent.chmod(0o755)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('non inscriptible', result.stderr)
        self.assertNotIn('Traceback', result.stderr)


    def test_clone_env_confirmation_approve_without_tty(self):
        # Voie chat (MCP_CHAT_APPROVAL=1 cote serveur) : la phrase tapee
        # dans la conversation arrive via MCP_APPROVE_CONFIRMATION.
        request = json.loads((self.pending / f'{self.request_id}.json').read_text(encoding='utf-8'))
        target = pathlib.Path(request['path'])
        target.write_text('contenu de test', encoding='utf-8')
        script = self.repo / 'scripts' / 'nebula-mcp-approve'
        wrong = self.run_approve(script, 'approve', self.request_id,
                                 env_extra={'MCP_APPROVE_CONFIRMATION': 'APPLIQUER autre-chose'})
        self.assertEqual(wrong.returncode, 1, wrong.stderr)
        self.assertTrue(target.exists(), 'confirmation fausse : fichier intact')
        self.assertTrue((self.pending / f'{self.request_id}.json').exists(),
                        'demande toujours en attente apres refus')
        ok = self.run_approve(script, 'approve', self.request_id,
                              env_extra={'MCP_APPROVE_CONFIRMATION': f'APPLIQUER {self.request_id}'})
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertFalse(target.exists(), 'retrait applique : fichier deplace en sauvegarde')
        self.assertTrue((self.pending / 'processed' / f'{self.request_id}.json').exists())
        self.assertTrue(any((self.repo / 'data' / 'backups').glob('*test.txt')), 'sauvegarde creee')


class ApproveRootsTest(unittest.TestCase):
    def test_missing_roots_are_skipped_not_fatal(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = pathlib.Path(tmp)
            real = base / 'real'
            real.mkdir()
            roots_file = base / 'allowed-paths'
            roots_file.write_text(f'{real}\n/var/www\n# commentaire\n\n', encoding='utf-8')
            with mock.patch.object(approve, 'ROOTS_FILE', roots_file):
                self.assertEqual(approve.roots(), [real.resolve()])


if __name__ == '__main__':
    unittest.main()
