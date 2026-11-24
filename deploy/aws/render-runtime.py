#!/usr/bin/env python3
"""Render an allowlisted Secrets Manager JSON value for systemd, without a shell."""
import argparse
import json
import os
import pathlib
import pwd
import subprocess
import sys
import tempfile
import unicodedata
import urllib.parse

ALLOWLIST = frozenset({
    'DATABASE_URL', 'BLOODLINK_APP_URL', 'RESEND_EMAIL_MODE', 'RESEND_API_KEY',
    'RESEND_FROM', 'RESEND_DONOR_ALERT_TEMPLATE_ID', 'RESEND_TEST_TO',
    'RESEND_LOCAL_TEST_RECIPIENTS', 'NODE_ENV', 'HOSTNAME', 'PORT', 'COOKIE_SECURE',
    'NOTIFICATION_EMAIL_TRANSPORT', 'BLOODLINK_SQS_QUEUE_URL', 'AWS_REGION',
})
FIXED = {'NODE_ENV': 'production', 'HOSTNAME': '0.0.0.0', 'PORT': '3000', 'COOKIE_SECURE': 'true'}


class ConfigurationError(ValueError):
    pass


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ConfigurationError('Duplicate configuration keys are not allowed.')
        result[key] = value
    return result


def runtime_values(raw):
    try:
        values = json.loads(raw, object_pairs_hook=unique_object)
    except ConfigurationError:
        raise
    except (ValueError, TypeError):
        raise ConfigurationError('The secret must contain one JSON object.') from None
    if not isinstance(values, dict) or not set(values).issubset(ALLOWLIST):
        raise ConfigurationError('The secret contains unsupported configuration keys.')
    for key, value in values.items():
        if not isinstance(value, str) or any(unicodedata.category(char) in ('Cc', 'Cs') or char == '\ufeff' for char in value):
            raise ConfigurationError('Configuration values must be strings without control characters.')
        if key in FIXED and value != FIXED[key]:
            raise ConfigurationError('Production runtime settings cannot be overridden.')
    if values.get('RESEND_LOCAL_TEST_RECIPIENTS', ''):
        raise ConfigurationError('Local email test recipients are not allowed in production.')
    database = values.get('DATABASE_URL', '')
    try:
        parsed = urllib.parse.urlsplit(database)
        ssl = urllib.parse.parse_qs(parsed.query).get('sslmode', [])
        valid_database = parsed.scheme in ('postgres', 'postgresql') and bool(parsed.hostname) and bool(parsed.path.lstrip('/')) and not parsed.fragment and len(ssl) == 1 and ssl[0] in ('require', 'verify-full')
    except (ValueError, TypeError):
        valid_database = False
    if not valid_database:
        raise ConfigurationError('DATABASE_URL must be a PostgreSQL URL with verified TLS enabled.')
    mode = values.get('RESEND_EMAIL_MODE', 'off').strip().lower() or 'off'
    if mode not in ('off', 'test', 'live'):
        raise ConfigurationError('RESEND_EMAIL_MODE must be off, test or live.')
    transport = values.get('NOTIFICATION_EMAIL_TRANSPORT', 'direct')
    if transport not in ('direct', 'sqs'):
        raise ConfigurationError('NOTIFICATION_EMAIL_TRANSPORT must be direct or sqs.')
    if values.get('AWS_REGION', 'ap-southeast-2') != 'ap-southeast-2':
        raise ConfigurationError('Notification AWS region must be ap-southeast-2.')
    if transport == 'sqs' and mode != 'off' and values.get('BLOODLINK_SQS_QUEUE_URL') != 'https://sqs.ap-southeast-2.amazonaws.com/753974371855/bloodlink-jobs':
        raise ConfigurationError('Configure the existing BloodLink SQS queue URL.')
    app_url = values.get('BLOODLINK_APP_URL', '')
    if app_url or mode != 'off':
        try:
            url = urllib.parse.urlsplit(app_url)
            hostname = (url.hostname or '').lower()
            valid_url = url.scheme == 'https' and bool(hostname) and hostname not in ('localhost', '127.0.0.1', '::1') and not hostname.endswith('.localhost') and not url.username and not url.password and not url.query and not url.fragment
        except (ValueError, TypeError):
            valid_url = False
        if not valid_url:
            raise ConfigurationError('BLOODLINK_APP_URL must be the public HTTPS website URL when supplied or email is enabled.')
    if mode != 'off':
        for key in (('RESEND_API_KEY', 'RESEND_DONOR_ALERT_TEMPLATE_ID') if transport == 'direct' else ('RESEND_DONOR_ALERT_TEMPLATE_ID',)):
            if not values.get(key, '').strip():
                raise ConfigurationError('Enabled email requires its sending key and published template.')
        if mode == 'live' and not values.get('RESEND_FROM', '').strip():
            raise ConfigurationError('Live email requires a verified sender address.')
    return {**values, **FIXED, 'RESEND_EMAIL_MODE': mode, 'RESEND_LOCAL_TEST_RECIPIENTS': ''}


def environment_text(values):
    # EnvironmentFile double-quote escaping, not shell execution or expansion.
    def quote(value):
        for char in ('\\', '"', '$', '`'):
            value = value.replace(char, '\\' + char)
        return '"' + value + '"'
    return ''.join(key + '=' + quote(value) + '\n' for key, value in sorted(values.items()))


def validate_application(values, node, release, runtime_user=None):
    script = "globalThis.fetch=async()=>{throw Error('Network is disabled for configuration validation')}; const {getEmailConfig}=await import('./lib/resend-email.mjs'); getEmailConfig(process.env,{requireApiKey:process.env.NOTIFICATION_EMAIL_TRANSPORT!=='sqs'}); if(process.env.NOTIFICATION_EMAIL_TRANSPORT==='sqs'){const {publisherConfiguration}=await import('./lib/sqs-outbox-publisher.mjs'); publisherConfiguration();}"
    identity = {}
    if runtime_user:
        try:
            account = pwd.getpwnam(runtime_user)
        except KeyError:
            raise ConfigurationError('The dedicated runtime account is missing.') from None
        if account.pw_uid == 0:
            raise ConfigurationError('Runtime validation must use an unprivileged account.')
        identity = {'user': account.pw_uid, 'group': account.pw_gid, 'extra_groups': []}
    try:
        result = subprocess.run([node, '--input-type=module', '-e', script], cwd=release, env={**values, 'PATH': '/usr/bin:/bin'}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20, check=False, **identity)
    except (OSError, subprocess.SubprocessError):
        raise ConfigurationError('The packaged runtime configuration check could not run.') from None
    if result.returncode:
        raise ConfigurationError('The packaged application rejected the email configuration.')


def write_environment(values, destination):
    destination = pathlib.Path(destination)
    if destination.is_symlink():
        raise ConfigurationError('The configuration output must not be a symlink.')
    fd, temporary = tempfile.mkstemp(prefix='.runtime-', dir=destination.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8', newline='\n') as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(environment_text(values))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, destination)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--secret-file', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--node')
    parser.add_argument('--release')
    parser.add_argument('--runtime-user')
    args = parser.parse_args()
    try:
        source = pathlib.Path(args.secret_file)
        if source.stat().st_size > 65536:
            raise ConfigurationError('The configuration secret is too large.')
        values = runtime_values(source.read_text(encoding='utf-8'))
        if bool(args.node) != bool(args.release):
            raise ConfigurationError('Both runtime validation arguments must be supplied together.')
        if args.node:
            validate_application(values, args.node, args.release, args.runtime_user)
        write_environment(values, args.output)
    except ConfigurationError as error:
        print(str(error), file=sys.stderr)
        return 1
    except (OSError, UnicodeError):
        print('The protected runtime configuration could not be read or written.', file=sys.stderr)
        return 1
    print('Protected production runtime configuration validated.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
