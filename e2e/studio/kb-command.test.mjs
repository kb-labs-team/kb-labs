import test from 'node:test'
import assert from 'node:assert/strict'
import { runProcessSync } from './kb-command.ts'

test('returns stdout when the command succeeds', () => {
  const output = runProcessSync(process.execPath, ['-e', 'process.stdout.write("ok")'])
  assert.equal(output, 'ok')
})

test('preserves cause, exit status, stdout, and stderr on failure', () => {
  const script = 'process.stdout.write("{\\"code\\":\\"KB_RESTART_WORK_IN_FLIGHT\\"}"); process.stderr.write("blocked by active work"); process.exit(7)'
  assert.throws(
    () => runProcessSync(process.execPath, ['-e', script], { stdio: 'pipe' }),
    (error) => {
      assert.ok(error instanceof Error)
      assert.ok(error.cause instanceof Error)
      assert.match(error.message, /exit status 7/)
      assert.match(error.message, /stdout:\n\{"code":"KB_RESTART_WORK_IN_FLIGHT"\}/)
      assert.match(error.message, /stderr:\nblocked by active work/)
      return true
    },
  )
})

test('redacts common secrets from command, stdout, and stderr', () => {
  const script = [
    'process.stdout.write(JSON.stringify({ password: "pw-value", apiKey: "key-value", token: "tok-value" }))',
    'process.stderr.write("Authorization: Bearer bearer-value secret=sec-value https://user:urlpass@example.test")',
    'process.exit(1)',
  ].join('; ')
  assert.throws(
    () => runProcessSync(process.execPath, ['-e', script, '--token=arg-token'], { stdio: 'pipe' }),
    (error) => {
      assert.ok(error instanceof Error)
      for (const secret of ['pw-value', 'key-value', 'tok-value', 'bearer-value', 'sec-value', 'urlpass', 'arg-token']) {
        assert.equal(error.message.includes(secret), false, `expected secret ${secret} to be redacted`)
      }
      assert.match(error.message, /\[REDACTED\]/)
      return true
    },
  )
})

test('bounds large stdout and stderr excerpts while preserving head and tail', () => {
  const script = 'process.stdout.write("HEAD-" + "x".repeat(4000) + "-TAIL"); process.exit(2)'
  assert.throws(
    () => runProcessSync(process.execPath, ['-e', script], { stdio: 'pipe' }),
    (error) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /HEAD-/)
      assert.match(error.message, /-TAIL/)
      assert.match(error.message, /\.\.\. \[truncated \d+ chars\] \.\.\./)
      assert.equal(error.message.includes('x'.repeat(2500)), false)
      return true
    },
  )
})

test('reports spawn error codes cleanly', () => {
  assert.throws(
    () => runProcessSync('/nonexistent/kb-command-binary-check', ['restart']),
    (error) => {
      assert.ok(error instanceof Error)
      assert.ok(error.cause instanceof Error)
      assert.match(error.message, /code ENOENT/)
      return true
    },
  )
})
