#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * harness/fuzz/run.js — damage profiles on purpose and check the engine copes.
 *
 * A colour engine reads files it did not write: downloads cut short, profiles
 * pulled out of images, files from tools with their own idea of the format. A
 * damaged one must end in a refused load or a clear Error. It must never hang
 * the process, run it out of memory, crash inside the engine, or hand back NaN
 * as a colour.
 *
 * WHAT A CASE IS. One clean file, damaged one way, then loaded. If it still
 * loads it is converted in both directions at three intents, through the
 * pipeline and through a built LUT. Five kinds of damage:
 *
 *   byte      One byte set to 0x00, 0x01 or 0xFF. Swept over the header, the
 *             tag table and the first 52 bytes of every tag, which is where
 *             the counts, sizes and offsets live. Exhaustive, no randomness.
 *   scatter   2, 8 or 64 random bytes changed. Half the cases aim at the
 *             header, tag table and tag headers; half land anywhere.
 *   burst     A run of 16 or 256 bytes zeroed or randomised, as a bad block
 *             or a failed write leaves it.
 *   truncate  The file cut short: at every tag boundary and just either side
 *             of it, and at random lengths.
 *   container For image files (JPEG, TIFF, PNG): single-byte changes over the
 *             first 700 bytes, scatter, burst and truncation, loaded with the
 *             embedded-profile search on.
 *
 * IT IS DETERMINISTIC. Every random choice comes from a generator seeded by
 * the master seed, the file name, the kind of damage and the round number.
 * The same command gives the same cases in the same order on any machine, and
 * adding a profile does not change the cases for the others. Each case has a
 * name, and --case replays one on its own.
 *
 * WHAT COUNTS AS A FAILURE.
 *
 *   HANG      no progress for --hang-ms (default 10 s); the child is killed
 *   DIED      the process ended: out of memory, stack overflow, fatal error
 *   SLOW      a load over 1 s, or a whole case over 5 s
 *   CRASH     a TypeError, RangeError or ReferenceError: the engine walked
 *             into bad data instead of refusing it
 *   LOADTHROW loadBinary threw; it should set lastError and return
 *   NAN       a conversion returned a non-finite number
 *   STRING    something threw a string, not an Error
 *
 * A refused load, and a plain Error from create() or transform(), are both
 * the right answer and are counted, not flagged.
 *
 * A HANG CANNOT BE CAUGHT IN-PROCESS, so the cases run in a child process
 * that reports before and after each one. The parent watches, kills a child
 * that stops reporting, records the case it was on, and starts another child
 * at the next case.
 *
 * WHICH FILES. By default the files the engine repository commits: its two
 * test profiles, a spread of the synthetic ones, and the image files in
 * __tests__/embedded. --profiles adds any folder, searched recursively, so
 * the licensed set in lcms_compat/profiles can be used without being here.
 *
 * Usage:
 *   node fuzz/run.js                         every kind, default files
 *   node fuzz/run.js --profiles <folder>     add a folder of profiles/images
 *   node fuzz/run.js --only-profiles <folder>   use that folder alone
 *   node fuzz/run.js --kinds byte,truncate   choose kinds
 *   node fuzz/run.js --rounds 500            random cases per file and setting
 *   node fuzz/run.js --seed 7                a different set of random cases
 *   node fuzz/run.js --case "<name>"         replay one case, in this process
 *   node fuzz/run.js --case "<name>" --write damaged.icc   and keep the bytes
 *   node fuzz/run.js --list                  print the case names and stop
 *   node fuzz/run.js --engine <src folder>   test another checkout of the engine
 *
 * Exit code 1 if any case failed. The log is results/fuzz/log.tsv.
 */
'use strict';

const fs   = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ENGINE_ROOT = path.join(__dirname, '..', '..');
const LOG_DIR     = path.join(__dirname, '..', 'results', 'fuzz');

// ---- arguments ----------------------------------------------------------

const argv = process.argv.slice(2);
function option(name, fallback){
    const index = argv.indexOf('--' + name);
    return (index !== -1 && argv[index + 1] !== undefined) ? argv[index + 1] : fallback;
}
const hasFlag = name => argv.includes('--' + name);

const MASTER_SEED   = String(option('seed', '1'));
const ROUNDS        = Number(option('rounds', 100));
const HANG_MS       = Number(option('hang-ms', 10000));
const KINDS         = String(option('kinds', 'byte,scatter,burst,truncate,container')).split(',');
const EXTRA_FOLDER  = option('profiles', null);
const ONLY_FOLDER   = option('only-profiles', null);
const REPLAY_CASE   = option('case', null);
const WRITE_TO      = option('write', null);
const CHILD_FROM    = option('child', null);
const ENGINE_SOURCE = option('engine', null);   // another checkout's src folder

const SLOW_LOAD_MS  = 1000;
const SLOW_CASE_MS  = 5000;
const TAG_SPAN      = 52;     // bytes of each tag the byte sweep covers
const CONTAINER_SPAN = 700;   // bytes of each image file the byte sweep covers

// ---- the files ----------------------------------------------------------

const PROFILE_FILE   = /\.(icc|icm)$/i;
const CONTAINER_FILE = /\.(jpe?g|tiff?|png)$/i;

function defaultFiles(){
    const tests = path.join(ENGINE_ROOT, '__tests__');
    const files = [
        path.join(tests, 'AdobeRGB1998.icc'),
        path.join(tests, 'GRACoL2006_Coated1v2.icc'),
    ];
    for(const name of ['synthetic_gray_g22.icc', 'synthetic_gray_sampled.icc', 'synthetic_02ch.icc',
                       'synthetic_03ch.icc', 'synthetic_04ch.icc', 'synthetic_06ch.icc', 'synthetic_15ch.icc']){
        files.push(path.join(tests, 'profiles', name));
    }
    const embedded = path.join(tests, 'embedded');
    if(fs.existsSync(embedded)){
        for(const name of fs.readdirSync(embedded).sort()){
            if(CONTAINER_FILE.test(name)) files.push(path.join(embedded, name));
        }
    }
    return files.filter(file => fs.existsSync(file));
}

function filesUnder(folder, list){
    for(const entry of fs.readdirSync(folder, { withFileTypes: true })
                         .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)){
        const full = path.join(folder, entry.name);
        if(entry.isDirectory()){
            if(entry.name !== 'node_modules') filesUnder(full, list);
        } else if(PROFILE_FILE.test(entry.name) || CONTAINER_FILE.test(entry.name)){
            list.push(full);
        }
    }
    return list;
}

function chosenFiles(){
    if(ONLY_FOLDER) return filesUnder(path.resolve(ONLY_FOLDER), []);
    const files = defaultFiles();
    if(EXTRA_FOLDER) filesUnder(path.resolve(EXTRA_FOLDER), files);
    return files;
}

// A case is named by the file's base name. Two files with one name in
// different folders would share case names, so the later one carries its
// parent folder too.
function labelFiles(files){
    const used = new Set();
    return files.map(file => {
        let label = path.basename(file);
        if(used.has(label)) label = path.basename(path.dirname(file)) + '/' + label;
        used.add(label);
        return { file, label, isContainer: CONTAINER_FILE.test(file) };
    });
}

const fileCache = new Map();
function cleanBytes(file){
    if(!fileCache.has(file)) fileCache.set(file, new Uint8Array(fs.readFileSync(file)));
    return fileCache.get(file);
}

// ---- seeded randomness --------------------------------------------------

function hashText(text){
    let hash = 0x811c9dc5;
    for(let index = 0; index < text.length; index++){
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
}

// mulberry32: small, fast, and the same in every JavaScript engine.
function generatorFor(caseName){
    let state = hashText(MASTER_SEED + '|' + caseName);
    return function next(){
        state = (state + 0x6D2B79F5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
}

const below = (random, limit) => Math.floor(random() * limit);

// ---- reading just enough of a profile to aim at it ----------------------

function readUint32(bytes, offset){
    if(offset + 4 > bytes.length) return 0;
    return (bytes[offset] << 24 | bytes[offset + 1] << 16 | bytes[offset + 2] << 8 | bytes[offset + 3]) >>> 0;
}

function tagsOf(bytes){
    const tags = [];
    const tagCount = Math.min(readUint32(bytes, 128), 200);
    const seenOffsets = new Set();
    for(let index = 0; index < tagCount; index++){
        const entry = 132 + index * 12;
        if(entry + 12 > bytes.length) break;
        const signature = String.fromCharCode(bytes[entry], bytes[entry + 1], bytes[entry + 2], bytes[entry + 3]);
        const offset = readUint32(bytes, entry + 4);
        const length = readUint32(bytes, entry + 8);
        if(seenOffsets.has(offset) || offset >= bytes.length) continue;
        seenOffsets.add(offset);
        tags.push({ signature, offset, length: Math.min(length, bytes.length - offset) });
    }
    return { tags, tagTableEnd: Math.min(132 + tagCount * 12, bytes.length) };
}

// The byte positions that carry structure: header, tag table, and the start
// of each tag. Random damage aimed here finds far more than damage spread
// over a megabyte of table data.
function structurePositions(bytes){
    const { tags, tagTableEnd } = tagsOf(bytes);
    const positions = [];
    for(let position = 0; position < tagTableEnd; position++) positions.push(position);
    for(const tag of tags){
        const end = Math.min(tag.offset + Math.min(TAG_SPAN, tag.length), bytes.length);
        for(let position = tag.offset; position < end; position++) positions.push(position);
    }
    return positions;
}

// ---- the list of cases --------------------------------------------------
//
// A case is { name, file, isContainer, kind, ... }. The name alone is enough
// to rebuild the damage, because the random ones seed their generator from it.

function casesForFile(entry){
    const bytes = cleanBytes(entry.file);
    const cases = [];
    const add = (kind, detail, extra) => cases.push(Object.assign(
        { name: entry.label + '|' + kind + '|' + detail, file: entry.file, isContainer: entry.isContainer, kind }, extra));

    if(entry.isContainer){
        if(!KINDS.includes('container')) return cases;
        const span = Math.min(CONTAINER_SPAN, bytes.length);
        for(let position = 0; position < span; position++){
            const values = new Set([0x00, 0xFF, bytes[position] ^ 0x01, bytes[position] ^ 0x80]);
            values.delete(bytes[position]);
            for(const value of values) add('container-byte', position + '=' + value, { position, value });
        }
        for(const count of [2, 8, 64]){
            for(let round = 0; round < ROUNDS; round++){
                add('container-scatter', count + '-' + round, { count, aimed: false });
            }
        }
        for(const length of [16, 256]){
            for(let round = 0; round < ROUNDS; round++) add('container-burst', length + '-' + round, { length });
        }
        for(let round = 0; round < ROUNDS * 2; round++) add('container-truncate', 'random-' + round, { random: true });
        return cases;
    }

    const { tags, tagTableEnd } = tagsOf(bytes);

    if(KINDS.includes('byte')){
        for(let position = 0; position < Math.min(tagTableEnd, 132 + 16 * 12); position++){
            // CMM type, date, platform to creator, and the reserved bytes are
            // never read for structure.
            if((position >= 4 && position < 8) || (position >= 24 && position < 36) || (position >= 84 && position < 128)) continue;
            for(const value of [0x00, 0xFF]){
                if(bytes[position] !== value) add('byte', (position < 128 ? 'header' : 'tagtable') + '+' + position + '=' + value, { position, value });
            }
        }
        for(const tag of tags){
            const span = Math.min(TAG_SPAN, tag.length);
            for(let relative = 0; relative < span; relative++){
                for(const value of [0x00, 0x01, 0xFF]){
                    if(bytes[tag.offset + relative] !== value){
                        add('byte', tag.signature.trim() + '+' + relative + '=' + value, { position: tag.offset + relative, value });
                    }
                }
            }
        }
    }

    if(KINDS.includes('scatter')){
        for(const count of [2, 8, 64]){
            for(let round = 0; round < ROUNDS; round++){
                add('scatter', count + '-aimed-' + round, { count, aimed: true });
                add('scatter', count + '-anywhere-' + round, { count, aimed: false });
            }
        }
    }

    if(KINDS.includes('burst')){
        for(const length of [16, 256]){
            for(let round = 0; round < ROUNDS; round++) add('burst', length + '-' + round, { length });
        }
    }

    if(KINDS.includes('truncate')){
        const cuts = new Set([0, 1, 4, 127, 128, 131, 132, tagTableEnd - 1, tagTableEnd, bytes.length - 1]);
        for(const tag of tags){
            for(const cut of [tag.offset - 1, tag.offset, tag.offset + 4, tag.offset + 8, tag.offset + 12,
                              tag.offset + tag.length - 1, tag.offset + tag.length]){
                if(cut >= 0 && cut < bytes.length) cuts.add(cut);
            }
        }
        for(const cut of Array.from(cuts).sort((a, b) => a - b)){
            if(cut >= 0 && cut < bytes.length) add('truncate', 'at-' + cut, { cut });
        }
        for(let round = 0; round < ROUNDS; round++) add('truncate', 'random-' + round, { random: true });
    }

    return cases;
}

function buildCases(){
    const cases = [];
    for(const entry of labelFiles(chosenFiles())){
        for(const oneCase of casesForFile(entry)) cases.push(oneCase);
    }
    return cases;
}

// ---- applying the damage ------------------------------------------------

function damagedBytes(oneCase){
    const clean = cleanBytes(oneCase.file);
    const random = generatorFor(oneCase.name);
    const kind = oneCase.kind.replace(/^container-/, '');

    if(kind === 'truncate'){
        const cut = oneCase.random ? below(random, clean.length) : oneCase.cut;
        return clean.slice(0, cut);
    }

    const bytes = clean.slice();
    if(kind === 'byte'){
        bytes[oneCase.position] = oneCase.value;
    } else if(kind === 'scatter'){
        const positions = oneCase.aimed ? structurePositions(clean) : null;
        for(let change = 0; change < oneCase.count; change++){
            const position = positions ? positions[below(random, positions.length)] : below(random, bytes.length);
            // Half the changes are a flipped bit, half a whole new byte: a
            // flipped bit keeps a count plausible, a new byte does not.
            bytes[position] = random() < 0.5 ? bytes[position] ^ (1 << below(random, 8)) : below(random, 256);
        }
    } else if(kind === 'burst'){
        const start = below(random, Math.max(1, bytes.length - oneCase.length));
        const zeroed = random() < 0.5;
        for(let position = start; position < Math.min(bytes.length, start + oneCase.length); position++){
            bytes[position] = zeroed ? 0 : below(random, 256);
        }
    }
    return bytes;
}

// ---- running one case ---------------------------------------------------

let engine = null;
function loadEngine(){
    if(!engine){
        engine = require(ENGINE_SOURCE ? path.join(path.resolve(ENGINE_SOURCE), 'main') : path.join(ENGINE_ROOT, 'src', 'main'));
        // The engine warns about odd profiles. Thousands of damaged ones would
        // bury the progress lines the parent reads.
        console.warn = () => {};
    }
    return engine;
}

const ACCIDENTS = [TypeError, RangeError, ReferenceError, SyntaxError];

function describeThrown(thrown, where){
    if(!(thrown instanceof Error)){
        return 'STRING threw a ' + typeof thrown + ' in ' + where + ': ' + String(thrown).slice(0, 70);
    }
    if(ACCIDENTS.some(type => thrown instanceof type)){
        const frame = ((thrown.stack || '').split('\n')[1] || '').trim().replace(/\(.*[\\/]/, '(').slice(0, 60);
        return 'CRASH ' + thrown.constructor.name + ' in ' + where + ': ' + String(thrown.message).slice(0, 70) + ' ' + frame;
    }
    return null;   // a plain Error is a refusal, which is the right answer
}

function runCase(oneCase){
    const { Transform, Profile } = loadEngine();
    const realLog = console.log;
    console.log = () => {};
    const problems = [];
    const started = Date.now();
    let state = 'refused';

    try {
        const bytes = damagedBytes(oneCase);

        let profile = null;
        try {
            profile = new Profile();
            profile.loadBinary(bytes, null, oneCase.isContainer);
            if(profile.loaded) state = 'loaded';
        } catch(thrown){
            problems.push('LOADTHROW ' + (thrown instanceof Error
                ? thrown.constructor.name + ': ' + String(thrown.message).slice(0, 80) : String(thrown).slice(0, 80)));
            profile = null;
        }
        if(Date.now() - started > SLOW_LOAD_MS) problems.push('SLOW load took ' + (Date.now() - started) + ' ms');

        if(profile && profile.loaded){
            const deviceChannels = profile.outputChannels;
            const deviceInputs = [0, 0.37, 1].map(level => new Array(deviceChannels).fill(level));
            const labInputs = [[0.5, 0.5, 0.5], [1, 0.5, 0.5], [0.2, 0.7, 0.3]];

            for(const direction of ['device to Lab', 'Lab to device']){
                for(const intent of [0, 1, 2]){
                    const where = direction + ', intent ' + intent;
                    try {
                        const transform = new Transform({ dataFormat: 'device', BPC: false });
                        if(direction === 'device to Lab') transform.create(profile, '*Lab', intent);
                        else transform.create('*Lab', profile, intent);
                        for(const input of (direction === 'device to Lab' ? deviceInputs : labInputs)){
                            const result = Array.from(transform.transform(input));
                            if(result.some(value => !isFinite(value))){
                                problems.push('NAN ' + where);
                                break;
                            }
                        }
                    } catch(thrown){
                        const description = describeThrown(thrown, where);
                        if(description) problems.push(description);
                    }
                }
            }

            // The image path: a built LUT and the integer kernels.
            for(const direction of ['device to sRGB', 'sRGB to device']){
                const where = direction + ', built LUT';
                try {
                    const transform = new Transform({ dataFormat: 'int8', buildLut: true });
                    let channels;
                    if(direction === 'device to sRGB'){ transform.create(profile, '*sRGB', 1); channels = deviceChannels; }
                    else { transform.create('*sRGB', profile, 1); channels = 3; }
                    const pixels = 16;
                    const input = new Uint8Array(pixels * channels);
                    for(let index = 0; index < input.length; index++) input[index] = (index * 37) & 255;
                    transform.transformArray(input, false, false, false, pixels);
                } catch(thrown){
                    const description = describeThrown(thrown, where);
                    if(description) problems.push(description);
                }
            }
        }
    } finally {
        console.log = realLog;
    }

    if(Date.now() - started > SLOW_CASE_MS) problems.push('SLOW case took ' + (Date.now() - started) + ' ms');
    return { state, problems };
}

// ---- modes --------------------------------------------------------------

const cases = buildCases();

if(hasFlag('list')){
    for(const oneCase of cases) console.log(oneCase.name);
    process.exit(0);
}

if(REPLAY_CASE !== null){
    const oneCase = cases.find(candidate => candidate.name === REPLAY_CASE);
    if(!oneCase){
        console.error('no case named "' + REPLAY_CASE + '" with these arguments. Use the same');
        console.error('--seed, --rounds, --kinds and --profiles as the run that reported it.');
        process.exit(2);
    }
    const bytes = damagedBytes(oneCase);
    const clean = cleanBytes(oneCase.file);
    console.log('');
    console.log('  case   : ' + oneCase.name);
    console.log('  file   : ' + path.relative(ENGINE_ROOT, oneCase.file).split(path.sep).join('/'));
    console.log('  length : ' + clean.length + ' -> ' + bytes.length);
    if(bytes.length === clean.length){
        const changed = [];
        for(let position = 0; position < bytes.length; position++){
            if(bytes[position] !== clean[position]) changed.push(position);
        }
        console.log('  changed: ' + changed.length + ' byte(s)');
        for(const position of changed.slice(0, 24)){
            console.log('             ' + String(position).padStart(8) + '   0x' + clean[position].toString(16).padStart(2, '0')
                + ' -> 0x' + bytes[position].toString(16).padStart(2, '0'));
        }
        if(changed.length > 24) console.log('             ... and ' + (changed.length - 24) + ' more');
    }
    if(WRITE_TO){
        fs.writeFileSync(path.resolve(WRITE_TO), bytes);
        console.log('  written: ' + path.resolve(WRITE_TO));
    }
    console.log('');
    console.log('  running it in this process. If it hangs, that is the result.');
    const outcome = runCase(oneCase);
    console.log('  ' + outcome.state + (outcome.problems.length ? '' : ', no problems'));
    for(const problem of outcome.problems) console.log('    ' + problem);
    console.log('');
    process.exit(outcome.problems.length ? 1 : 0);
}

if(CHILD_FROM !== null){
    for(let index = Number(CHILD_FROM); index < cases.length; index++){
        process.stdout.write('#' + index + '\n');
        const outcome = runCase(cases[index]);
        process.stdout.write('=' + index + '\t' + outcome.state + '\t' + outcome.problems.join(' | ') + '\n');
    }
    process.exit(0);
}

// ---- the parent ---------------------------------------------------------

const results = new Array(cases.length).fill(null);

fs.mkdirSync(LOG_DIR, { recursive: true });
const LOG_FILE = path.join(LOG_DIR, 'log.tsv');
fs.writeFileSync(LOG_FILE, 'case\tstate\tproblems\n');

function record(index, state, problems){
    results[index] = { state, problems };
    fs.appendFileSync(LOG_FILE, cases[index].name + '\t' + state + '\t' + problems.join(' | ') + '\n');
}

function runChildFrom(firstIndex){
    return new Promise(resolve => {
        const childArguments = ['--max-old-space-size=1500', __filename].concat(
            argv.filter(argument => argument !== '--child'), ['--child', String(firstIndex)]);
        const child = spawn(process.execPath, childArguments, { stdio: ['ignore', 'pipe', 'pipe'] });
        let buffered = '', errorOutput = '';
        let lastStarted = firstIndex - 1, lastFinished = firstIndex - 1, killedForHang = false;
        let watchdog = null;
        const resetWatchdog = () => {
            clearTimeout(watchdog);
            watchdog = setTimeout(() => { killedForHang = true; child.kill(); }, HANG_MS);
        };
        resetWatchdog();

        child.stderr.on('data', chunk => { errorOutput = (errorOutput + chunk).slice(-4000); });
        child.stdout.on('data', chunk => {
            buffered += chunk;
            let lineEnd;
            while((lineEnd = buffered.indexOf('\n')) >= 0){
                const line = buffered.slice(0, lineEnd);
                buffered = buffered.slice(lineEnd + 1);
                if(line[0] === '#'){
                    lastStarted = Number(line.slice(1));
                    resetWatchdog();
                } else if(line[0] === '='){
                    const fields = line.slice(1).split('\t');
                    const index = Number(fields[0]);
                    record(index, fields[1], fields[2] ? fields[2].split(' | ') : []);
                    lastFinished = index;
                }
            }
        });
        child.on('close', exitCode => {
            clearTimeout(watchdog);
            if(lastFinished >= cases.length - 1) return resolve(cases.length);
            // A child that ended before starting a case did not fail a case:
            // the tool or the engine did not start. Stop, or every case in
            // the list would be recorded as a death.
            if(lastStarted < firstIndex && !killedForHang){
                console.error('');
                console.error('  The child process ended before running a case (exit code ' + exitCode + '):');
                console.error('');
                console.error(errorOutput.split('\n').slice(0, 12).map(line => '    ' + line).join('\n'));
                process.exit(2);
            }
            const culprit = lastStarted > lastFinished ? lastStarted : lastFinished + 1;
            const reason = (errorOutput.split('\n').find(line => /Error|FATAL|heap|memory|stack/i.test(line)) || '').trim().slice(0, 100);
            record(culprit, 'none', [killedForHang
                ? 'HANG no progress for ' + HANG_MS + ' ms, process killed'
                : 'DIED exit code ' + exitCode + (reason ? ', ' + reason : '')]);
            resolve(culprit + 1);
        });
    });
}

(async () => {
    const startedAt = Date.now();
    console.log('');
    console.log('==============================================================');
    console.log(' FUZZ — damaged profiles and image files');
    console.log('==============================================================');
    console.log(' seed   : ' + MASTER_SEED + '    rounds: ' + ROUNDS + '    kinds: ' + KINDS.join(', '));
    console.log(' files  : ' + new Set(cases.map(oneCase => oneCase.file)).size + '    cases: ' + cases.length);
    console.log('');

    let nextIndex = 0, lastReported = 0;
    const progress = setInterval(() => {
        const finished = results.filter(Boolean).length;
        if(finished !== lastReported){
            lastReported = finished;
            console.log('   ... ' + finished + ' of ' + cases.length);
        }
    }, 15000);
    while(nextIndex < cases.length) nextIndex = await runChildFrom(nextIndex);
    clearInterval(progress);

    // ---- per file and kind ----
    const table = new Map();
    cases.forEach((oneCase, index) => {
        const key = oneCase.name.split('|')[0] + '\t' + oneCase.kind;
        if(!table.has(key)) table.set(key, { cases: 0, loaded: 0, refused: 0, failed: 0 });
        const row = table.get(key);
        const result = results[index] || { state: 'none', problems: ['NO RESULT'] };
        row.cases++;
        if(result.state === 'loaded') row.loaded++;
        if(result.state === 'refused') row.refused++;
        if(result.problems.length) row.failed++;
    });

    console.log('  file                               kind                 cases   loaded  refused   failed');
    console.log('  ---------------------------------  ------------------  ------  -------  -------  -------');
    for(const [key, row] of table){
        const [label, kind] = key.split('\t');
        console.log('  ' + label.slice(0, 33).padEnd(35) + kind.padEnd(18)
            + String(row.cases).padStart(8) + String(row.loaded).padStart(9)
            + String(row.refused).padStart(9) + String(row.failed || '').padStart(9));
    }

    // ---- failures, grouped by what went wrong ----
    const groups = new Map();
    cases.forEach((oneCase, index) => {
        const result = results[index];
        for(const problem of (result ? result.problems : ['NO RESULT'])){
            const signature = problem.replace(/[0-9]{2,}/g, 'N');
            if(!groups.has(signature)) groups.set(signature, []);
            groups.get(signature).push(oneCase.name);
        }
    });

    const failedCases = results.filter(result => !result || result.problems.length).length;
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(0);
    console.log('');
    console.log('  ' + cases.length + ' cases in ' + seconds + ' s: '
        + results.filter(result => result && result.state === 'loaded').length + ' still loaded, '
        + results.filter(result => result && result.state === 'refused').length + ' refused, '
        + failedCases + ' failed.');
    console.log('  log: ' + path.relative(process.cwd(), LOG_FILE).split(path.sep).join('/'));

    if(groups.size){
        console.log('');
        console.log('  FAILURES, grouped. Replay one with --case "<name>" and the same arguments.');
        const ordered = Array.from(groups).sort((a, b) => b[1].length - a[1].length);
        for(const [signature, names] of ordered){
            console.log('');
            console.log('  [' + names.length + '] ' + signature);
            for(const name of names.slice(0, 4)) console.log('        ' + name);
            if(names.length > 4) console.log('        ... and ' + (names.length - 4) + ' more');
        }
        console.log('');
        process.exit(1);
    }
    console.log('');
    console.log('  PASS — no hang, no crash, no NaN, nothing slow.');
    console.log('');
})();
