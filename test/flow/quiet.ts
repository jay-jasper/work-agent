// Loaded before the program where a test runs all of it, so that it reaches neither the user's screen nor their keychain.
import {desktop} from '../../src/flow/daemon.ts'
import {keychain} from '../../src/flow/secret.ts'

desktop.notify = async what => { console.error(`told: ${what}`) }
keychain.there = false
if (process.env.TEST_THROWS) setTimeout(() => { void Promise.reject(new Error('nobody catches this')) }, 500)
