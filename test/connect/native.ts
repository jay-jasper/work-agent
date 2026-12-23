// The connectors as machine code, with what the tests need: see test:native in package.json.
import './preload.ts'
import {runBuiltin} from '../../src/connect/builtin.ts'

await runBuiltin(process.argv[2]!)
