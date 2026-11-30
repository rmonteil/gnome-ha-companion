// SPDX-License-Identifier: GPL-2.0-or-later
// Usage: gjs -m tests/runFakeServer.js [port]
import {main} from './fakeHomeAssistant.js';
import System from 'system';

main(Number(System.programArgs[0] ?? 8123));
