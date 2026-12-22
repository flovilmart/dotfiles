#!/usr/bin/env node
// Fake child that spawns a long sleep grandchild, records its pid, and hangs.
import { spawn } from 'node:child_process'
import fs from 'node:fs'

const sleep = spawn('sleep', ['30'], { stdio: 'ignore' })
fs.writeFileSync(process.env.PI_BG_GRANDCHILD_PID_FILE, `${sleep.pid}\n`)
setInterval(() => {}, 60_000)
