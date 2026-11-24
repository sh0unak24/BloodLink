"""Offline tests: no AWS calls, real secrets, root privileges or service changes."""
import importlib.util
import io
import json
import os
import pathlib
import re
import shlex
import shutil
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

    def test_sqs_publisher_configuration_needs_no_sending_key_and_keeps_queue_region_fixed(self):
        config = dict(RESEND_EMAIL_MODE='live', RESEND_DONOR_ALERT_TEMPLATE_ID='fixture-template',
                      RESEND_FROM='BloodLink <alerts@mail.example>', BLOODLINK_APP_URL='https://bloodlink.example',
                      NOTIFICATION_EMAIL_TRANSPORT='sqs', AWS_REGION='ap-southeast-2',
                      BLOODLINK_SQS_QUEUE_URL='https://sqs.ap-southeast-2.amazonaws.com/753974371855/bloodlink-jobs')
        result = values(**config)
        self.assertNotIn('RESEND_API_KEY', result)
        for change in ({'AWS_REGION': 'us-east-1'}, {'BLOODLINK_SQS_QUEUE_URL': 'https://attacker.example/queue'},
                       {'NOTIFICATION_EMAIL_TRANSPORT': 'other'}, {'NOTIFICATION_EMAIL_TRANSPORT': 'direct'}):
            with self.subTest(change=change), self.assertRaises(runtime.ConfigurationError):
                values(**{**config, **change})

    def test_legacy_direct_secret_is_accepted_without_injecting_sqs_settings(self):
        legacy = dict(RESEND_EMAIL_MODE='live', RESEND_API_KEY='offline-fixture-only',
                      RESEND_DONOR_ALERT_TEMPLATE_ID='offline-template',
                      RESEND_FROM='BloodLink <alerts@mail.fixture.org>',
                      BLOODLINK_APP_URL='https://bloodlink24.in')
        result = values(**legacy)
        for key in ('NOTIFICATION_EMAIL_TRANSPORT', 'BLOODLINK_SQS_QUEUE_URL', 'AWS_REGION'):
            self.assertNotIn(key, result)
            self.assertNotIn(key + '=', runtime.environment_text(result))
        # Run the real application validator with network access disabled by its
        # wrapper. A legacy direct secret still needs and retains its sending key.
        node = shutil.which('node')
        self.assertIsNotNone(node)
        runtime.validate_application(result, node, str(HERE.parent.parent))
        self.assertEqual(result['RESEND_API_KEY'], legacy['RESEND_API_KEY'])
        with self.assertRaises(runtime.ConfigurationError):
            values(**{**legacy, 'RESEND_API_KEY': ''})

    def test_direct_mode_can_stage_queue_settings_without_switching_delivery(self):
        result = values(RESEND_EMAIL_MODE='live', RESEND_API_KEY='offline-fixture-only',
                        RESEND_DONOR_ALERT_TEMPLATE_ID='offline-template',
                        RESEND_FROM='BloodLink <alerts@mail.fixture.org>',
                        BLOODLINK_APP_URL='https://bloodlink24.in',
                        NOTIFICATION_EMAIL_TRANSPORT='direct', AWS_REGION='ap-southeast-2',
                        BLOODLINK_SQS_QUEUE_URL='https://sqs.ap-southeast-2.amazonaws.com/753974371855/bloodlink-jobs')
        self.assertEqual(result['NOTIFICATION_EMAIL_TRANSPORT'], 'direct')
        node = shutil.which('node')
        self.assertIsNotNone(node)
        runtime.validate_application(result, node, str(HERE.parent.parent))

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

    def run_archive(self, extra=None, missing=None):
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
                for name in ('server.js', 'scripts/worker.mjs', 'deploy/aws/render-runtime.py',
                             'deploy/aws/bloodlink-worker.service.template'):
                    if name == missing:
                        continue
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

    def test_missing_worker_template_is_rejected_before_activation(self):
        self.assertNotEqual(self.run_archive(missing='deploy/aws/bloodlink-worker.service.template').returncode, 0)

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
            env = {**os.environ, 'APP_ROOT': str(app), 'WORK_DIR': str(work), 'SERVICE_FILE': str(service),
                   'WORKER_SERVICE_FILE': str(root / 'bloodlink-worker.service'),
                   'PREVIOUS_WORKER_ACTIVE': '0', 'PREVIOUS_WORKER_ENABLED': '0',
                   'PREVIOUS_CURRENT': str(root / 'old'), 'PREVIOUS_ACTIVE': '1', 'PREVIOUS_ENABLED': '1',
                   'SYSTEMD_LOG': str(root / 'systemd.log')}
            result = subprocess.run(['bash', '-c', shell], env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((app / 'current').resolve(), (root / 'old').resolve())
            self.assertEqual((app / 'shared/runtime.env').read_text(), 'OLD=protected')
            self.assertEqual(service.read_text(), 'old service')
            calls = (root / 'systemd.log').read_text()
            self.assertIn('stop bloodlink.service', calls)
            self.assertIn('start bloodlink.service', calls)


class WorkerBootstrapLifecycleTests(unittest.TestCase):
    """Execute shipped Bash lifecycle code against disposable files and mock PID1.

    No root operations, real systemd, AWS requests, PostgreSQL or email provider
    calls are made. Only the network health probe is replaced in activation;
    actual snapshot, activation, rollback and exit-handler code is exercised.
    """

    def exercise(self, *, existing=True, worker_active=True, worker_enabled=True,
                 fail_worker='', fail_web=False, fail_before_activation=False,
                 fail_restore=False, repeat=False):
        text = (HERE / 'user-data.sh').read_text()
        functions = 'rollback(){' + text.split('rollback(){', 1)[1].split("\ntrap 'FAILED_LINE=", 1)[0]
        snapshot = text.split('[[ ! -L "$APP_ROOT/shared/runtime.env"', 1)[1].split("\nlog 'Downloading", 1)[0]
        snapshot = '[[ ! -L "$APP_ROOT/shared/runtime.env"' + snapshot
        activation = text.split('# All downloads, digest checks, extraction and configuration checks completed.\n', 1)[1]
        activation, replacements = re.subn(r"python3 - <<'PY'\n.*?\nPY\n", 'web_health\n', activation, count=1, flags=re.S)
        self.assertEqual(replacements, 1, 'Only the web network probe is mocked.')
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory).resolve()
            app, old, new = root / 'app', root / 'old', root / 'new'
            work, state = app / '.bootstrap.offline', root / 'state'
            (app / 'shared').mkdir(parents=True)
            work.mkdir(); state.mkdir(); old.mkdir(); new.mkdir()
            (new / 'deploy/aws').mkdir(parents=True)
            (new / 'deploy/aws/bloodlink-worker.service.template').write_text('new worker service')
            (work / 'runtime.env').write_text('NEW=fixture\n')
            (work / 'bloodlink.service').write_text('new web service')
            service, worker_service = root / 'web.service', root / 'worker.service'
            if existing:
                (app / 'current').symlink_to(old)
                (app / 'shared/runtime.env').write_text('OLD=fixture\n')
                service.write_text('old web service')
                worker_service.write_text('old worker service')
                for flag in ('bloodlink.service.active', 'bloodlink.service.enabled'):
                    (state / flag).touch()
                if worker_active:
                    (state / 'bloodlink-worker.service.active').touch()
                if worker_enabled:
                    (state / 'bloodlink-worker.service.enabled').touch()
            mock_commands = r'''
record(){
  local current=none config=none
  [[ ! -L "$APP_ROOT/current" ]] || current="$(readlink "$APP_ROOT/current")"
  if [[ -f "$APP_ROOT/shared/runtime.env" ]]; then
    if grep -q '^NEW=' "$APP_ROOT/shared/runtime.env"; then config=new; else config=old; fi
  fi
  printf '%s|current=%s|config=%s\n' "$*" "$current" "$config" >> "$EVENTS"
}
log(){ record "log $*"; }
systemctl(){
  local operation="$1" unit="${@: -1}" path
  record "systemctl $*"
  if [[ "$unit" == bloodlink-worker.service && "$FAIL_WORKER" == stop-old && "$operation" == stop && ! -f "$STATE/failed-once" ]]; then
    touch "$STATE/failed-once"; return 1
  fi
  if [[ "$unit" == bloodlink-worker.service && ( "$FAIL_WORKER" == rollback-stop || "$FAIL_WORKER" == rollback-disable ) && -L "$APP_ROOT/current" && "$(readlink "$APP_ROOT/current")" == "$RELEASE" ]]; then
    if [[ "$operation" == restart ]]; then touch "$STATE/$unit.active"; return 1; fi
    if [[ "$operation" == stop && "$FAIL_WORKER" == rollback-stop ]]; then return 1; fi
    if [[ "$operation" == disable && "$FAIL_WORKER" == rollback-disable ]]; then return 1; fi
  fi
  if [[ "$unit" == bloodlink-worker.service && "$operation" == "$FAIL_WORKER" && ! -f "$STATE/failed-once" && -L "$APP_ROOT/current" && "$(readlink "$APP_ROOT/current")" == "$RELEASE" ]]; then
    touch "$STATE/failed-once"; return 1
  fi
  case "$operation" in
    daemon-reload) return 0 ;;
    is-active) [[ -f "$STATE/$unit.active" ]] ;;
    is-enabled) [[ -f "$STATE/$unit.enabled" ]] ;;
    stop) rm -f "$STATE/$unit.active" ;;
    disable) rm -f "$STATE/$unit.enabled" ;;
    enable|start|restart)
      if [[ "$unit" == bloodlink-worker.service ]]; then path="$WORKER_SERVICE_FILE"; else path="$SERVICE_FILE"; fi
      [[ -f "$path" ]] || return 1
      if [[ "$operation" == enable ]]; then touch "$STATE/$unit.enabled"; else touch "$STATE/$unit.active"; fi ;;
    *) return 98 ;;
  esac
}
install(){
  while [[ $# -gt 2 ]]; do shift; done
  record "install $(basename "$1") $(basename "$2")"
  if [[ "$FAIL_RESTORE" == 1 && "$(basename "$1")" == previous.worker.service ]]; then return 1; fi
  cp "$1" "$2"
}
mv(){
  [[ "$1" == -Tf ]] || return 97
  shift
  python3 -c 'import os,sys; os.replace(sys.argv[1],sys.argv[2])' "$1" "$2"
}
web_health(){
  record web-health
  [[ "$FAIL_WEB" == 0 ]]
}
'''
            env = {**os.environ, 'APP_ROOT': str(app), 'WORK_DIR': str(work), 'RELEASE': str(new),
                   'SERVICE_FILE': str(service), 'WORKER_SERVICE_FILE': str(worker_service),
                   'PREVIOUS_CURRENT': str(old) if existing else '',
                   'PREVIOUS_ACTIVE': '1' if existing else '0', 'PREVIOUS_ENABLED': '1' if existing else '0',
                   'PREVIOUS_WORKER_ACTIVE': '0', 'PREVIOUS_WORKER_ENABLED': '0',
                   'ACTIVATED': '0', 'FAILED_LINE': '0', 'EVENTS': str(root / 'events'), 'STATE': str(state),
                   'FAIL_WORKER': fail_worker, 'FAIL_WEB': '1' if fail_web else '0',
                   'FAIL_RESTORE': '1' if fail_restore else '0'}
            shell = '\n'.join(['set -Eeuo pipefail', mock_commands, functions,
                               "trap 'FAILED_LINE=$LINENO' ERR", 'trap finish EXIT', snapshot,
                               'exit 17' if fail_before_activation else activation])
            result = subprocess.run(['bash', '-c', shell], env=env, capture_output=True, text=True)
            if repeat and result.returncode == 0:
                work.mkdir()
                (work / 'runtime.env').write_text('NEW=fixture\n')
                (work / 'bloodlink.service').write_text('new web service')
                env.update(PREVIOUS_CURRENT=str(new), PREVIOUS_ACTIVE='1', PREVIOUS_ENABLED='1')
                result = subprocess.run(['bash', '-c', shell], env=env, capture_output=True, text=True)
            return {
                'result': result,
                'current': str((app / 'current').resolve()) if (app / 'current').is_symlink() else None,
                'old': str(old), 'new': str(new),
                'environment': (app / 'shared/runtime.env').read_text() if (app / 'shared/runtime.env').exists() else None,
                'web_unit': service.read_text() if service.exists() else None,
                'worker_unit': worker_service.read_text() if worker_service.exists() else None,
                'recovery_exists': work.is_dir(),
                'active': {name: (state / (name + '.active')).exists() for name in ('bloodlink.service', 'bloodlink-worker.service')},
                'enabled': {name: (state / (name + '.enabled')).exists() for name in ('bloodlink.service', 'bloodlink-worker.service')},
                'events': (root / 'events').read_text().splitlines(),
            }

    def test_new_instance_starts_worker_after_web_health_and_enables_reboot_startup(self):
        outcome = self.exercise(existing=False)
        self.assertEqual(outcome['result'].returncode, 0, outcome['result'].stderr)
        self.assertEqual(outcome['current'], outcome['new'])
        self.assertEqual(outcome['worker_unit'], 'new worker service')
        self.assertTrue(all(outcome['active'].values()))
        self.assertTrue(all(outcome['enabled'].values()))
        events = outcome['events']
        health = next(i for i, event in enumerate(events) if event.startswith('web-health|'))
        restart = next(i for i, event in enumerate(events) if event.startswith('systemctl restart bloodlink-worker.service|'))
        install = next(i for i, event in enumerate(events) if event.startswith('install bloodlink-worker.service.template'))
        self.assertLess(health, install)
        self.assertLess(install, restart)

    def test_existing_worker_is_stopped_before_environment_and_release_switch(self):
        outcome = self.exercise()
        self.assertEqual(outcome['result'].returncode, 0, outcome['result'].stderr)
        stopped = [event for event in outcome['events'] if event.startswith('systemctl stop bloodlink-worker.service|')]
        self.assertTrue(stopped)
        self.assertIn('current=' + outcome['old'], stopped[0])
        self.assertIn('config=old', stopped[0])
        self.assertEqual(outcome['worker_unit'], 'new worker service')

    def test_repeated_bootstrap_reinstalls_one_unit_and_keeps_worker_enabled(self):
        outcome = self.exercise(repeat=True)
        self.assertEqual(outcome['result'].returncode, 0, outcome['result'].stderr)
        self.assertTrue(outcome['active']['bloodlink-worker.service'])
        self.assertTrue(outcome['enabled']['bloodlink-worker.service'])
        self.assertEqual(outcome['worker_unit'], 'new worker service')
        self.assertEqual(sum(event.startswith('systemctl restart bloodlink-worker.service|') for event in outcome['events']), 2)

    def test_worker_startup_failures_restore_previous_release_units_and_service_states(self):
        for operation in ('enable', 'restart', 'is-enabled', 'is-active'):
            with self.subTest(operation=operation):
                outcome = self.exercise(fail_worker=operation)
                self.assertNotEqual(outcome['result'].returncode, 0)
                self.assertEqual(outcome['current'], outcome['old'])
                self.assertEqual(outcome['environment'], 'OLD=fixture\n')
                self.assertEqual(outcome['web_unit'], 'old web service')
                self.assertEqual(outcome['worker_unit'], 'old worker service')
                self.assertTrue(all(outcome['active'].values()))
                self.assertTrue(all(outcome['enabled'].values()))
                events = outcome['events']
                old_restart = next(i for i, event in enumerate(events) if event.startswith('systemctl start bloodlink-worker.service|'))
                self.assertIn('current=' + outcome['old'], events[old_restart])
                self.assertIn('config=old', events[old_restart])

    def test_rollback_preserves_previously_disabled_and_inactive_worker(self):
        for active, enabled in ((False, False), (True, False), (False, True)):
            with self.subTest(active=active, enabled=enabled):
                outcome = self.exercise(worker_active=active, worker_enabled=enabled, fail_worker='restart')
                self.assertNotEqual(outcome['result'].returncode, 0)
                self.assertEqual(outcome['worker_unit'], 'old worker service')
                self.assertEqual(outcome['active']['bloodlink-worker.service'], active)
                self.assertEqual(outcome['enabled']['bloodlink-worker.service'], enabled)
                self.assertTrue(outcome['active']['bloodlink.service'])

    def test_failed_first_boot_removes_new_units_environment_and_enabled_worker(self):
        outcome = self.exercise(existing=False, fail_worker='restart')
        self.assertNotEqual(outcome['result'].returncode, 0)
        self.assertIsNone(outcome['current'])
        self.assertIsNone(outcome['environment'])
        self.assertIsNone(outcome['web_unit'])
        self.assertIsNone(outcome['worker_unit'])
        self.assertFalse(any(outcome['active'].values()))
        self.assertFalse(any(outcome['enabled'].values()))

    def test_web_health_failure_does_not_start_new_worker_and_restores_old_worker(self):
        outcome = self.exercise(fail_web=True)
        self.assertNotEqual(outcome['result'].returncode, 0)
        self.assertEqual(outcome['current'], outcome['old'])
        self.assertTrue(outcome['active']['bloodlink-worker.service'])
        self.assertFalse(any(event.startswith('systemctl restart bloodlink-worker.service|') for event in outcome['events']))

    def test_validation_failure_leaves_existing_worker_and_runtime_untouched(self):
        outcome = self.exercise(fail_before_activation=True)
        self.assertNotEqual(outcome['result'].returncode, 0)
        self.assertEqual(outcome['current'], outcome['old'])
        self.assertEqual(outcome['environment'], 'OLD=fixture\n')
        self.assertEqual(outcome['worker_unit'], 'old worker service')
        self.assertTrue(outcome['active']['bloodlink-worker.service'])
        self.assertTrue(outcome['enabled']['bloodlink-worker.service'])
        forbidden = ('systemctl stop ', 'systemctl restart ', 'systemctl enable ', 'systemctl disable ')
        self.assertFalse(any(event.startswith(forbidden) for event in outcome['events']))

    def test_old_worker_stop_failure_aborts_before_switching_runtime(self):
        outcome = self.exercise(fail_worker='stop-old')
        self.assertNotEqual(outcome['result'].returncode, 0)
        self.assertEqual(outcome['current'], outcome['old'])
        self.assertEqual(outcome['environment'], 'OLD=fixture\n')
        self.assertTrue(outcome['active']['bloodlink-worker.service'])
        self.assertFalse(any(event.startswith('web-health|') for event in outcome['events']))

    def test_rollback_cannot_switch_runtime_when_new_worker_will_not_stop(self):
        outcome = self.exercise(fail_worker='rollback-stop')
        self.assertNotEqual(outcome['result'].returncode, 0)
        self.assertEqual(outcome['current'], outcome['new'])
        self.assertEqual(outcome['environment'], 'NEW=fixture\n')
        self.assertEqual(outcome['worker_unit'], 'new worker service')
        self.assertTrue(outcome['recovery_exists'])
        self.assertTrue(any('Rollback needs operator attention' in event for event in outcome['events']))
        self.assertFalse(any(event.startswith('systemctl start ') for event in outcome['events']))

    def test_failed_unit_restore_keeps_services_stopped_and_private_recovery_files(self):
        outcome = self.exercise(fail_worker='restart', fail_restore=True)
        self.assertNotEqual(outcome['result'].returncode, 0)
        self.assertFalse(any(outcome['active'].values()))
        self.assertFalse(any(outcome['enabled'].values()))
        self.assertTrue(outcome['recovery_exists'])
        self.assertTrue(any('Rollback needs operator attention' in event for event in outcome['events']))
        self.assertFalse(any(event.startswith('systemctl start ') for event in outcome['events']))

    def test_rollback_disable_failure_cannot_switch_to_a_partially_restored_runtime(self):
        outcome = self.exercise(fail_worker='rollback-disable')
        self.assertNotEqual(outcome['result'].returncode, 0)
        self.assertEqual(outcome['current'], outcome['new'])
        self.assertEqual(outcome['environment'], 'NEW=fixture\n')
        self.assertTrue(outcome['recovery_exists'])
        self.assertTrue(any('Rollback needs operator attention' in event for event in outcome['events']))
        self.assertFalse(any(event.startswith('systemctl start ') for event in outcome['events']))


if __name__ == '__main__':
    unittest.main()
