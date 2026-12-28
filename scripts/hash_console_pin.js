#!/usr/bin/env node
'use strict';

const { hashConsolePin } = require('../abby-edge/console_pin.js');

function usage() {
  process.stderr.write(
    'Hash an /ARC01 console PIN with scrypt.\n' +
    'Reads the PIN from stdin, or from --pin-env VAR_NAME.\n' +
    'Do not pass the PIN on the command line.\n' +
    'Usage: node scripts/hash_console_pin.js [--pin-env VAR_NAME]\n'
  );
}

function readStdin() {
  return new Promise(function (resolve, reject) {
    const chunks = [];
    process.stdin.on('data', function (chunk) { chunks.push(chunk); });
    process.stdin.on('end', function () {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    process.stdin.on('error', reject);
  });
}

function parseArgs(argv) {
  const args = argv.slice(2);
  if (args.indexOf('-h') !== -1 || args.indexOf('--help') !== -1) {
    return { help: true };
  }
  const envIdx = args.indexOf('--pin-env');
  if (envIdx !== -1) {
    const name = args[envIdx + 1];
    if (!name || name.charAt(0) === '-') return { error: 'missing_pin_env_name' };
    if (args.length !== 2) return { error: 'unexpected_args' };
    return { pinEnv: name };
  }
  if (args.length) return { error: 'unexpected_args' };
  return {};
}

async function main() {
  const parsed = parseArgs(process.argv);
  if (parsed.help) {
    usage();
    process.exit(0);
  }
  if (parsed.error) {
    usage();
    process.exit(2);
  }

  let pin = '';
  if (parsed.pinEnv) {
    pin = process.env[parsed.pinEnv];
    if (typeof pin !== 'string') {
      process.stderr.write('Environment variable ' + parsed.pinEnv + ' is not set.\n');
      process.exit(2);
    }
  } else {
    if (process.stdin.isTTY) {
      process.stderr.write('Enter the console PIN, then press Ctrl-D:\n');
    }
    pin = await readStdin();
  }

  try {
    const encoded = hashConsolePin(pin);
    process.stdout.write('ABBY_CONSOLE_PIN_HASH=' + encoded + '\n');
  } catch (err) {
    process.stderr.write('PIN must be a trimmed string of 6 to 64 characters.\n');
    process.exit(1);
  }
}

main().catch(function (err) {
  process.stderr.write(String((err && err.message) || err) + '\n');
  process.exit(1);
});
