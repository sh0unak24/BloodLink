"""Offline tests: no AWS calls, real secrets, root privileges or service changes."""
import importlib.util
import io
import json
import os
import pathlib
import shlex
import stat
import subprocess
import sys
import tarfile
import tempfile
import types
import unittest
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location('bloodlink_runtime', HERE / 'render-runtime.py')
runtime = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runtime)
DATABASE = 'postgresql://fixture:fixture@database.example/bloodlink?sslmode=require'


def values(**extra):
    return runtime.runtime_values(json.dumps({'DATABASE_URL': DATABASE, **extra}))


class RuntimeConfigurationTests(unittest.TestCase):
    def test_off_mode_allows_pending_public_url_and_sets_production_defaults(self):
        result = values()
        self.assertEqual(result['RESEND_EMAIL_MODE'], 'off')
        self.assertNotIn('BLOODLINK_APP_URL', result)
        self.assertEqual({key: result[key] for key in runtime.FIXED}, runtime.FIXED)
        self.assertEqual(values(BLOODLINK_APP_URL='https://bloodlink.example')['BLOODLINK_APP_URL'], 'https://bloodlink.example')

    def test_duplicates_unknown_variables_and_non_string_values_are_rejected(self):
        with self.assertRaises(runtime.ConfigurationError):
            runtime.runtime_values('{"DATABASE_URL":"one","DATABASE_URL":"two"}')
        for extra in ({'NODE_OPTIONS': '--inspect'}, {'AWS_ACCESS_KEY_ID': 'fixture'}, {'RESEND_API_KEY': None}, {'PORT': 3000}):
            with self.subTest(extra=extra), self.assertRaises(runtime.ConfigurationError):
                values(**extra)

    def test_control_characters_and_fixed_setting_overrides_are_rejected(self):
        for key, value in [('RESEND_API_KEY', 'first\nNEXT_PUBLIC_SECRET=second'), ('RESEND_FROM', 'a\rb'), ('NODE_ENV', 'development'), ('COOKIE_SECURE', 'false'), ('PORT', '4000'), ('HOSTNAME', '127.0.0.1'), ('RESEND_LOCAL_TEST_RECIPIENTS', 'inbox@example.com')]:
            with self.subTest(key=key), self.assertRaises(runtime.ConfigurationError):
                values(**{key: value})

    def test_database_requires_tls_and_enabled_email_requires_public_https(self):
        for url in ['', 'https://database.example/db', DATABASE.replace('require', 'disable'), DATABASE.split('?')[0]]:
            with self.subTest(url=url), self.assertRaises(runtime.ConfigurationError):
                values(DATABASE_URL=url)
        live = dict(RESEND_EMAIL_MODE='live', RESEND_API_KEY='fixture-only', RESEND_DONOR_ALERT_TEMPLATE_ID='fixture-template', RESEND_FROM='BloodLink <alerts@mail.example>')
        for url in ['', 'http://bloodlink.example', 'https://localhost', 'https://user:pass@bloodlink.example', 'https://bloodlink.example?secret=fixture']:
            with self.subTest(url=url), self.assertRaises(runtime.ConfigurationError):
                values(**live, BLOODLINK_APP_URL=url)
        self.assertEqual(values(**live, BLOODLINK_APP_URL='https://bloodlink.example')['RESEND_EMAIL_MODE'], 'live')

    def test_systemd_values_preserve_shell_metacharacters_without_expansion(self):
        original = 'dollar$();`literal`quote"slash\\percent%'
        text = runtime.environment_text(values(RESEND_API_KEY=original))
        line = next(line for line in text.splitlines() if line.startswith('RESEND_API_KEY='))
        encoded = line.split('=', 1)[1]
        self.assertTrue(encoded.startswith('"') and encoded.endswith('"'))
        encoded = encoded[1:-1]
        decoded = ''
        position = 0
        while position < len(encoded):
            if encoded[position] == '\\' and position + 1 < len(encoded) and encoded[position + 1] in '\\"$`':
                position += 1
            decoded += encoded[position]
            position += 1
        self.assertEqual(decoded, original)
        self.assertEqual(len(text.splitlines()), len(values(RESEND_API_KEY=original)))

    def test_output_is_private_and_a_rejected_secret_does_not_replace_existing_configuration(self):
        with tempfile.TemporaryDirectory() as directory:
            output = pathlib.Path(directory) / 'runtime.env'
            secret = pathlib.Path(directory) / 'secret.json'
            runtime.write_environment(values(), output)
            self.assertEqual(stat.S_IMODE(output.stat().st_mode), 0o600)
            previous = output.read_bytes()
            secret.write_text(json.dumps({'DATABASE_URL': DATABASE, 'NODE_OPTIONS': 'fixture-private-value'}))
            result = subprocess.run([sys.executable, '-B', str(HERE / 'render-runtime.py'), '--secret-file', str(secret), '--output', str(output)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 1)
            self.assertNotIn('fixture-private-value', result.stdout + result.stderr)
            self.assertEqual(output.read_bytes(), previous)

    def test_packaged_application_validation_drops_root_and_does_not_inherit_cloud_credentials(self):
        with mock.patch.object(runtime.pwd, 'getpwnam', return_value=types.SimpleNamespace(pw_uid=1234, pw_gid=1234)), mock.patch.object(runtime.subprocess, 'run', return_value=types.SimpleNamespace(returncode=0)) as run:
            runtime.validate_application(values(), '/usr/bin/node', '/release', 'bloodlink')
            self.assertEqual(run.call_args.kwargs['user'], 1234)
            self.assertEqual(run.call_args.kwargs['group'], 1234)
            self.assertEqual(run.call_args.kwargs['extra_groups'], [])
            self.assertEqual(set(run.call_args.kwargs['env']), set(values()) | {'PATH'})


class ArchiveAndRollbackTests(unittest.TestCase):
    @staticmethod
    def extraction_code():
        text = (HERE / 'user-data.sh').read_text()
        return text.split("python3 - \"$WORK_DIR/application.tar.gz\" \"$WORK_DIR/release\" <<'PY'\n", 1)[1].split('\nPY\n', 1)[0]

    def run_archive(self, extra=None):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            archive, destination = root / 'application.tar.gz', root / 'release'
            destination.mkdir()
            with tarfile.open(archive, 'w:gz') as target:
                entry = tarfile.TarInfo('.')
                entry.type = tarfile.DIRTYPE
                target.addfile(entry)
                for name in ('node_modules', '.next/static', 'lib'):
                    entry = tarfile.TarInfo('./' + name)
                    entry.type = tarfile.DIRTYPE
                    target.addfile(entry)
                for name in ('server.js', 'scripts/worker.mjs', 'deploy/aws/render-runtime.py'):
                    entry = tarfile.TarInfo('./' + name)
                    entry.size = 2
                    target.addfile(entry, io.BytesIO(b'ok'))
                if extra:
                    target.addfile(extra, io.BytesIO(b'x' * extra.size) if extra.isfile() else None)
            result = subprocess.run([sys.executable, '-B', '-c', self.extraction_code(), str(archive), str(destination)], capture_output=True, text=True)
            if result.returncode == 0:
                self.assertEqual((destination / 'server.js').read_text(), 'ok')
            self.assertFalse((root / 'outside').exists())
            return result

    def test_regular_gnu_tar_root_and_required_runtime_layout_extract(self):
        self.assertEqual(self.run_archive().returncode, 0)

    def test_traversal_links_duplicate_paths_and_env_files_are_rejected(self):
        for name, kind in [('../outside', tarfile.REGTYPE), ('/outside', tarfile.REGTYPE), ('./link', tarfile.SYMTYPE), ('./hardlink', tarfile.LNKTYPE), ('./server.js', tarfile.REGTYPE), ('./.env.local', tarfile.REGTYPE), ('./.aws/credentials', tarfile.REGTYPE)]:
            entry = tarfile.TarInfo(name)
            entry.type = kind
            entry.size = 1 if kind == tarfile.REGTYPE else 0
            entry.linkname = '../outside'
            with self.subTest(name=name):
                self.assertNotEqual(self.run_archive(entry).returncode, 0)

    def test_failed_activation_restores_previous_release_environment_and_service_with_mocked_systemd(self):
        text = (HERE / 'user-data.sh').read_text()
        rollback = 'rollback(){' + text.split('rollback(){', 1)[1].split('\nfinish(){', 1)[0]
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            app, work = root / 'app', root / 'work'
            app.mkdir(); work.mkdir(); (app / 'shared').mkdir()
            (root / 'old').mkdir(); (root / 'new').mkdir()
            (app / 'current').symlink_to(root / 'new')
            for file, content in [('previous.env', 'OLD=protected'), ('previous.service', 'old service')]:
                (work / file).write_text(content)
            service = root / 'bloodlink.service'
            service.write_text('new service')
            (app / 'shared/runtime.env').write_text('NEW=protected')
            shell = '\n'.join([
                'set -e', 'log(){ :; }',
                'systemctl(){ printf "%s\\n" "$*" >> "$SYSTEMD_LOG"; }',
                'install(){ while [[ $# -gt 2 ]]; do shift; done; cp "$1" "$2"; }',
                "mv(){ [[ $1 == '-Tf' ]] || return 99; shift; python3 -c 'import os,sys; os.replace(sys.argv[1],sys.argv[2])' \"$1\" \"$2\"; }",
                rollback, 'rollback',
            ])
            env = {**os.environ, 'APP_ROOT': str(app), 'WORK_DIR': str(work), 'SERVICE_FILE': str(service), 'PREVIOUS_CURRENT': str(root / 'old'), 'PREVIOUS_ACTIVE': '1', 'PREVIOUS_ENABLED': '1', 'SYSTEMD_LOG': str(root / 'systemd.log')}
            result = subprocess.run(['bash', '-c', shell], env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((app / 'current').resolve(), (root / 'old').resolve())
            self.assertEqual((app / 'shared/runtime.env').read_text(), 'OLD=protected')
            self.assertEqual(service.read_text(), 'old service')
            calls = (root / 'systemd.log').read_text()
            self.assertIn('stop bloodlink.service', calls)
            self.assertIn('start bloodlink.service', calls)


if __name__ == '__main__':
    unittest.main()
