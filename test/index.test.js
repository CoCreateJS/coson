import test from "node:test";
import assert from "node:assert/strict";
import { decode, decodeSegments, decodeSegmentsAsync, encode, encodeAsync, encodeSegments } from "../src/index.js";

function same(actual, expected) {
    if (expected instanceof Date) {
        assert.ok(actual instanceof Date);
        assert.ok(Object.is(actual.getTime(), expected.getTime()));
    } else if (expected instanceof RegExp) {
        assert.ok(actual instanceof RegExp);
        assert.equal(actual.source, expected.source);
        assert.equal(actual.flags, expected.flags);
        assert.equal(actual.lastIndex, expected.lastIndex);
    } else if (expected instanceof ArrayBuffer) {
        assert.equal(actual.constructor, Uint8Array);
        assert.deepEqual(new Uint8Array(actual), new Uint8Array(expected));
    } else if (ArrayBuffer.isView(expected)) {
        assert.equal(actual.constructor, Uint8Array);
        assert.deepEqual(new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength), new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength));
    } else if (expected instanceof Map) {
        assert.ok(actual instanceof Map);
        assert.equal(actual.size, expected.size);
        for (const [key, value] of expected) same(actual.get(key), value);
    } else if (expected instanceof Set) {
        assert.ok(actual instanceof Set);
        assert.deepEqual([...actual], [...expected]);
    } else if (Array.isArray(expected)) {
        assert.ok(Array.isArray(actual));
        assert.equal(actual.length, expected.length);
        expected.forEach((item, index) => same(actual[index], item));
    } else if (expected && typeof expected === "object") {
        assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort());
        for (const key of Object.keys(expected)) same(actual[key], expected[key]);
    } else if (typeof expected === "number" && Number.isNaN(expected)) {
        assert.ok(Number.isNaN(actual));
    } else {
        assert.ok(Object.is(actual, expected), `Expected ${String(expected)}, got ${String(actual)}`);
    }
}

function varuint(value) {
    const bytes = [];

    do {
        let byte = value & 127;
        value = Math.floor(value / 128);
        if (value) byte |= 128;
        bytes.push(byte);
    } while (value);

    return bytes;
}

function packedSegments(segments) {
    const encoder = new TextEncoder();
    const json = encoder.encode(segments.json);
    const index = segments.index;
    const output = [83, 66, 67, segments.version, segments.flags];

    output.push(...varuint(json.length), ...varuint(segments.binaries.length));

    if (segments.flags & 2) {
        assert.ok(index instanceof Uint8Array);
        output.push(...varuint(index.length), ...index);
    }

    output.push(...json);

    for (const section of segments.binaries) {
        const bytes = new Uint8Array(section.buffer, section.byteOffset, section.byteLength);
        output.push(...varuint(bytes.length), 0, ...bytes);
    }

    return Uint8Array.from(output);
}

function setBinaryIndex(segments, binaryEntries) {
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const [full] = JSON.parse(decoder.decode(segments.index));

    return {
        ...segments,
        index: encoder.encode(JSON.stringify([full, binaryEntries]))
    };
}

test("round-trips primitives, Unicode, and special numbers", () => {
    for (const value of [null, undefined, true, false, 0, -0, NaN, Infinity, -Infinity, "🌍 café", 0n, -(2n ** 200n)]) {
        const bytes = encode(value);
        assert.ok(bytes instanceof Uint8Array);
        same(decode(bytes, { operators: true }), value);
    }
});

test("round-trips nested values and collision-shaped user data", () => {
    const value = {
        undefinedValue: undefined,
        bigint: 123456789012345678901234n,
        date: new Date(1794966471263),
        invalidDate: new Date(NaN),
        nan: NaN,
        negativeZero: -0,
        regexp: Object.assign(/abc/gi, { lastIndex: 2 }),
        map: new Map([["key", new Set([1, 2])]]),
        literal: { $number: "-0" },
        operatorString: "$undefined",
        nested: [{ text: "hello" }, undefined]
    };
    same(decode(encode(value), { operators: true }), value);
});

test("normalizes native binary values to exact bytes", () => {
    const values = [
        new Int8Array([-1, 0, 127]), new Uint8Array([0, 1, 255]),
        new Uint8ClampedArray([0, 128, 255]), new Int16Array([-32768, 4, 32767]),
        new Uint16Array([0, 513, 65535]), new Int32Array([-1, 42]),
        new Uint32Array([0, 4294967295]), new Float32Array([Math.PI, -0]),
        new Float64Array([Math.PI, NaN, Infinity, -Infinity, -0]),
        Uint8Array.from([0, 255, 128]).buffer
    ];
    if (typeof BigInt64Array !== "undefined") values.push(new BigInt64Array([-9n, 10n]), new BigUint64Array([0n, 18446744073709551615n]));
    for (const value of values) same(decode(encode(value), { operators: true }), value);
});

test("typed arrays can view the original encoded buffer", () => {
    const bytes = encode({ body: new Uint8Array(1024 * 1024).fill(0xa5) });
    const restored = decode(bytes, { operators: true });
    assert.equal(restored.body.buffer, bytes.buffer);
    assert.equal(restored.body.byteLength, 1024 * 1024);
});

test("supports binary views and inspection without reconstruction", () => {
    const view = new DataView(Uint8Array.from([1, 2, 3, 4]).buffer, 1, 2);
    const restoredView = decode(encode(view), { operators: true });
    assert.ok(restoredView instanceof Uint8Array);
    assert.deepEqual(new Uint8Array(restoredView.buffer, restoredView.byteOffset, restoredView.byteLength), new Uint8Array([2, 3]));

    if (typeof Buffer !== "undefined") {
        const buffer = Buffer.from([5, 6, 7]);
        assert.equal(decode(encode(buffer), { operators: true }).constructor, Uint8Array);
        assert.deepEqual(decode(encode(buffer), { operators: true }), new Uint8Array(buffer));
    }

    const payload = encode({ value: undefined, date: new Date(1234) });
    const inspected = decode(payload, { operators: false });
    assert.deepEqual(inspected.value, "$undefined");
    assert.deepEqual(inspected.date, { $date: 1234 });
});

test("defaults to operator-preserving decoding", () => {
    const result = decode(encode({ date: new Date(1234) }));
    assert.deepEqual(result, { date: { $date: 1234 } });
});

test("associates CRUD binaries with each object and reassembles repeatedly", () => {
    const value = {
        execute: "db.object.create",
        object: [
            {
                name: "image.png",
                nested: { preview: new Uint8Array([1, 2, 3]) },
                source: new Uint16Array([300, 400])
            },
            {
                name: "video.mp4",
                file: new ArrayBuffer(4)
            }
        ]
    };
    const frame = encode(value, { operators: true });
    let prepared = decode(frame, { operators: false });

    assert.equal(Object.hasOwn(prepared, "$binary"), false);
    assert.deepEqual(prepared.object[0].nested.preview, { $binary: 0 });
    assert.deepEqual(prepared.object[0].source, { $binary: 1 });
    assert.deepEqual(prepared.object[1].file, { $binary: 0 });
    assert.deepEqual(prepared.object[0].$binary[0], value.object[0].nested.preview);
    same(prepared.object[0].$binary[1], value.object[0].source);
    same(prepared.object[1].$binary[0], value.object[1].file);

    const initial = prepared;
    for (let i = 0; i < 3; i++) {
        const repacked = encode(prepared, { operators: false });
        prepared = decode(repacked, { operators: false });
    }

    assert.deepEqual(prepared, initial);
    same(decode(encode(prepared, { operators: false }), { operators: true }), value);
});

test("supports object-local binaries on a single CRUD object", () => {
    const value = {
        execute: "db.object.update",
        object: { id: "asset-1", file: new Uint8Array([9, 8, 7]) }
    };
    const prepared = decode(encode(value), { operators: false });

    assert.deepEqual(prepared.object.file, { $binary: 0 });
    assert.deepEqual(prepared.object.$binary[0], new Uint8Array([9, 8, 7]));
    same(decode(encode(prepared, { operators: false }), { operators: true }), value);
});

test("forwards independent prepared owners in either envelope form", () => {
    for (const key of ["execute", "method"]) {
        const prepared = {
            [key]: "db.object.create",
            object: [
                { file: { $binary: 0 }, $binary: [new Uint8Array([1])] },
                { file: { $binary: 0 }, $binary: [new Uint8Array([2])] }
            ]
        };
        for (const [pack, unpack] of [[encode, decode], [encodeSegments, decodeSegments]])
            assert.deepEqual(unpack(pack(prepared, { operators: false })), prepared);
    }
});

test("preserves independent binary owners on CRUD update responses", () => {
    const source = Uint8Array.from([90, 1, 2, 3, 91]);
    const view = source.subarray(1, 4);
    const empty = new Uint8Array(0);
    const response = {
        success: true,
        execute: "db.object.update",
        storage: "dev",
        database: "app",
        array: "files",
        object: [{
            uuid: "leaf-a",
            src: { $binary: 0 },
            preview: { $binary: 0 },
            empty: { $binary: 1 },
            $binary: [view, empty]
        }],
        $update: [{ uuid: "leaf-a", src: { $binary: 0 }, $binary: [view] }]
    };

    const segments = encodeSegments(response, { operators: false });
    assert.equal(segments.binaries.length, 3);
    assert.equal(segments.binaries[0].buffer, source.buffer);
    assert.equal(segments.binaries[2].buffer, source.buffer);
    assert.equal(segments.binaries[0].byteOffset, view.byteOffset);
    assert.equal(segments.binaries[2].byteOffset, view.byteOffset);
    assert.equal(segments.binaries[1].byteLength, 0);

    for (const [pack, unpack] of [[encode, decode], [encodeSegments, decodeSegments]]) {
        const wire = pack(response, { operators: false });
        const preserved = unpack(wire, { operators: false });

        assert.deepEqual(preserved.object[0].src, { $binary: 0 });
        assert.deepEqual(preserved.object[0].preview, { $binary: 0 });
        assert.deepEqual(preserved.object[0].empty, { $binary: 1 });
        assert.deepEqual(preserved.$update[0].src, { $binary: 0 });
        assert.deepEqual([...preserved.object[0].$binary[0]], [1, 2, 3]);
        assert.equal(preserved.object[0].$binary[1].byteLength, 0);
        assert.deepEqual([...preserved.$update[0].$binary[0]], [1, 2, 3]);

        for (const operators of [true, "binary"]) {
            const reconstructed = unpack(wire, { operators });
            assert.deepEqual([...reconstructed.object[0].src], [1, 2, 3]);
            assert.deepEqual([...reconstructed.object[0].preview], [1, 2, 3]);
            assert.equal(reconstructed.object[0].empty.byteLength, 0);
            assert.deepEqual([...reconstructed.$update[0].src], [1, 2, 3]);
            assert.equal(Object.hasOwn(reconstructed.object[0], "$binary"), false);
            assert.equal(Object.hasOwn(reconstructed.$update[0], "$binary"), false);
        }
    }

    if (typeof Buffer !== "undefined") {
        const buffer = Buffer.from([8, 7, 6, 5]);
        const bufferView = buffer.subarray(1, 3);
        const forwarded = encodeSegments({
            execute: "db.object.update",
            object: { uuid: "leaf-a", src: { $binary: 0 }, $binary: [bufferView] }
        }, { operators: false });
        assert.equal(forwarded.binaries[0].buffer, buffer.buffer);
        assert.equal(forwarded.binaries[0].byteOffset, bufferView.byteOffset);
        assert.equal(forwarded.binaries[0].byteLength, 2);
    }
});

test("supports global and per-object binary owners in update requests", () => {
    const requests = [
        {
            execute: "db.object.update",
            storage: "dev",
            database: "app",
            array: "files",
            filter: { query: { category: "document" }, limit: 0 },
            $update: { $set: { src: new Uint8Array([1, 2]) } }
        },
        {
            execute: "db.object.update",
            storage: "dev",
            database: "app",
            array: "files",
            upsert: true,
            object: [
                { uuid: "leaf-a", $update: { $set: { src: new Uint8Array([3]) } } },
                { uuid: "leaf-b", $update: { $set: { src: new Uint8Array([4]) } } }
            ],
            $update: { $set: { preview: new Uint8Array([5, 6]) } }
        }
    ];

    for (const request of requests) {
        for (const [pack, unpack] of [[encode, decode], [encodeSegments, decodeSegments]]) {
            const wire = pack(request);
            const received = unpack(wire, { operators: true });
            same(received, request);

            const preserved = unpack(wire, { operators: false });
            if (request.object) {
                assert.deepEqual(preserved.object.map(owner => owner.$binary?.length ?? 0), [1, 1]);
                assert.equal(preserved.$update.$binary.length, 1);
            } else {
                assert.equal(preserved.$update.$binary.length, 1);
            }
        }
    }

    const preparedGlobal = {
        execute: "db.object.update",
        storage: "dev",
        database: "app",
        array: "files",
        filter: { query: { category: "document" }, limit: 0 },
        $update: { $set: { src: { $binary: 0 } }, $binary: [new Uint8Array([7, 8])] }
    };

    for (const [pack, unpack] of [[encode, decode], [encodeSegments, decodeSegments]]) {
        const preserved = unpack(pack(preparedGlobal, { operators: false }), { operators: false });
        assert.deepEqual(preserved.$update.$set.src, { $binary: 0 });
        assert.deepEqual([...preserved.$update.$binary[0]], [7, 8]);
    }
});

test("rejects update binary references outside or borrowed across owners", () => {
    const bytes = new Uint8Array([1, 2]);
    const prepared = {
        execute: "db.object.update",
        object: { uuid: "leaf-a", src: { $binary: 0 }, $binary: [bytes] },
        $update: { $set: { preview: { $binary: 0 } } }
    };

    assert.throws(
        () => encode(prepared, { operators: false }),
        /binary reference outside CRUD object scope/
    );

    assert.throws(
        () => encode({
            ...prepared,
            $update: { $set: { preview: "plain" } },
            filter: { query: { attachment: { $binary: 0 } } }
        }, { operators: false }),
        /binary reference outside CRUD object scope/
    );

    assert.throws(
        () => encode({
            execute: "db.object.update",
            object: { uuid: "leaf-a", src: { $binary: 0 }, $binary: [bytes, new Uint8Array([3])] }
        }, { operators: false }),
        /unreferenced object binary section/
    );

    assert.throws(
        () => encode({
            execute: "db.object.update",
            object: { uuid: "leaf-a", src: { $binary: 1 }, $binary: [bytes] }
        }, { operators: false }),
        /invalid object binary reference/
    );

    assert.throws(
        () => encode({
            execute: "db.object.create",
            object: { uuid: "leaf-a" },
            $update: { $set: { src: { $binary: 0 } }, $binary: [bytes] }
        }, { operators: false }),
        /binary reference outside CRUD object scope/
    );
});

test("rejects a transport section shared between update owners", () => {
    const segments = encodeSegments({
        execute: "db.object.update",
        object: { uuid: "leaf-a", src: new Uint8Array([1]) },
        $update: { uuid: "leaf-a", preview: new Uint8Array([2]) }
    });
    const first = segments.json.indexOf('"$binary":0');
    const second = segments.json.indexOf('"$binary":1');
    assert.notEqual(first, -1);
    assert.notEqual(second, -1);
    const json = segments.json.slice(0, second) + '"$binary":0' + segments.json.slice(second + '"$binary":1'.length);

    assert.throws(
        () => decodeSegments({ ...segments, json }, { operators: false }),
        /binary section is shared between objects/
    );
});

test("reassembles mutated object-local binary arrays without stale references", () => {
    const prepared = decode(encode({
        execute: "db.object.create",
        object: { first: new Uint8Array([1]) }
    }), { operators: false });

    prepared.object.$binary.push(new Uint8Array(new Uint16Array([20, 30]).buffer));
    prepared.object.second = { $binary: 1 };
    const received = decode(encode(prepared, { operators: false }), { operators: true });

    assert.deepEqual(received.object.first, new Uint8Array([1]));
    same(received.object.second, new Uint16Array([20, 30]));

    delete prepared.object.second;
    prepared.object.$binary.splice(1, 1);
    const withoutRemovedBinary = decode(encode(prepared, { operators: false }), { operators: true });
    assert.deepEqual(withoutRemovedBinary.object.first, new Uint8Array([1]));
    assert.equal(Object.hasOwn(withoutRemovedBinary.object, "second"), false);
});

test("preserves ordinary binary application data", () => {
    const value = {
        execute: "db.object.create",
        object: { binary: ["application data"], file: new Uint8Array([1]) }
    };
    assert.deepEqual(decode(encode(value)).object.binary, value.object.binary);
});

test("preserves ordinary binary-looking strings", () => {
    const value = {
        execute: "db.object.create",
        object: { label: "binary[0]", file: new Uint8Array([1]) }
    };

    assert.equal(decode(encode(value)).object.label, "binary[0]");
});

test("rejects malformed frames and unsupported input", () => {
    assert.throws(() => decode(new Uint8Array([1, 2, 3])), /COSON/);
    assert.throws(() => decode(Uint8Array.from([...encode(null), 0])), /trailing/i);
    const circular = {};
    circular.self = circular;
    assert.throws(() => encode(circular), /circular reference/i);
});

test("segmented CoSON keeps structured JSON readable and binary sections native", () => {
    const value = { execute: "db.object.update", object: { label: "readable", file: new Uint16Array([100, 200]) } };
    const segments = encodeSegments(value);
    assert.equal(typeof segments.json, "string");
    assert.match(segments.json, /readable/);
    assert.equal(segments.binaries.length, 1);
    same(decodeSegments(segments, { operators: true }), value);

    const preserved = decodeSegments(segments, { operators: false });
    assert.deepEqual(preserved.object.file, { $binary: 0 });
    assert.equal(preserved.object.$binary[0].byteLength, 4);
});

test("segmented reconstruction normalizes Uint8Array subclasses without copying", () => {
    class ByteView extends Uint8Array {}

    const sections = [
        new Uint8Array([2, 4, 6]),
        Buffer.from([8, 10, 12]),
        Buffer.from([99, 14, 16, 18, 99]).subarray(1, 4),
        new ByteView(new Uint8Array([99, 20, 22, 24, 99]).buffer, 1, 3),
        Buffer.alloc(0)
    ];
    const expected = [
        [2, 4, 6], [8, 10, 12], [14, 16, 18], [20, 22, 24], []
    ];

    for (const [index, section] of sections.entries()) {
        const encoded = encodeSegments({ value: new Uint8Array(expected[index]) });
        encoded.binaries[0] = section;
        const decoded = decodeSegments(encoded, { operators: true }).value;

        assert.equal(decoded.constructor, Uint8Array);
        assert.deepEqual([...decoded], expected[index]);
        assert.equal(decoded.buffer, section.buffer);
        assert.equal(decoded.byteOffset, section.byteOffset);
        assert.equal(decoded.byteLength, section.byteLength);
        if (Object.getPrototypeOf(section) === Uint8Array.prototype)
            assert.equal(decoded, section);
        else
            assert.notEqual(decoded, section);
    }
});

test("packed and operator-preserving binary reconstruction uses plain Uint8Array", () => {
    const bytes = Buffer.from([31, 32, 33]);
    const packed = decode(encode({ value: bytes }), { operators: true });
    assert.equal(packed.value.constructor, Uint8Array);
    assert.deepEqual([...packed.value], [31, 32, 33]);

    const segments = encodeSegments({
        execute: "db.object.create",
        object: [{ uuid: "binary-owner", value: bytes }]
    });
    segments.binaries[0] = bytes;
    const preserved = decodeSegments(segments, { operators: false });
    assert.equal(preserved.object[0].$binary.length, 1);
    assert.equal(preserved.object[0].$binary[0].constructor, Uint8Array);
    assert.deepEqual([...preserved.object[0].$binary[0]], [31, 32, 33]);
    assert.equal(preserved.object[0].$binary[0].buffer, bytes.buffer);

    const prepared = {
        execute: "db.object.create",
        object: [{ value: { $binary: 0 }, $binary: [bytes] }]
    };
    const forwardedSegments = encodeSegments(prepared, { operators: false });
    const forwarded = decodeSegments(forwardedSegments, { operators: false });
    const forwardedBytes = forwarded.object[0].$binary[0];
    assert.equal(forwardedBytes.constructor, Uint8Array);
    assert.deepEqual([...forwardedBytes], [31, 32, 33]);
    assert.equal(forwardedBytes.buffer, bytes.buffer);
    assert.equal(forwardedBytes.byteOffset, bytes.byteOffset);
});

test("segmented encoding still rejects SharedArrayBuffer-backed binary input", () => {
    if (typeof SharedArrayBuffer === "undefined") return;
    const bytes = new Uint8Array(new SharedArrayBuffer(3));
    assert.throws(() => encode({ value: bytes }), /shared buffers are unsupported/);
    assert.throws(() => encodeSegments({ value: bytes }), /shared buffers are unsupported/);
});

test("serializes shared references independently across encoding APIs", () => {
    const values = [
        { nested: { value: undefined } },
        [1, undefined],
        new Date(1234),
        Object.assign(/abc/g, { lastIndex: 2 }),
        new Map([["key", { value: 1 }]]),
        new Set([1, 2]),
        new Uint8Array([1, 2]).buffer,
        new Uint16Array([100, 200]),
        new DataView(new Uint8Array([1, 2]).buffer),
        { $number: "-0" }
    ];
    if (typeof Buffer !== "undefined") values.push(Buffer.from([1, 2]));
    for (const [pack, unpack] of [[encode, decode], [encodeSegments, decodeSegments]]) {
        for (const index of [true, false]) {
            for (const shared of values) {
                const value = { a: shared, b: [shared, { c: shared }] };
                const result = unpack(pack(value, { index }), { operators: true });
                same(result, value);
                assert.notEqual(result.a, result.b[0]);
                assert.notEqual(result.b[0], result.b[1].c);
            }
            const shared = { name: "example", nested: { active: true } };
            const envelope = {
                execute: "db.object.update",
                object: [{ profile: shared }],
                $update: [{ profile: shared }]
            };
            for (const operators of [true, false]) {
                const result = unpack(pack(envelope, { operators, index }), { operators: false });
                assert.deepEqual(result, envelope);
                assert.notEqual(result.object[0].profile, result.$update[0].profile);
            }
        }
    }
});

test("rejects active ancestor cycles across encoding APIs", () => {
    const direct = {};
    direct.self = direct;
    const indirect = { child: [] };
    indirect.child.push(indirect);
    const map = new Map();
    map.set("self", map);
    const set = new Set();
    set.add(set);
    const regexp = /abc/;
    regexp.lastIndex = regexp;
    for (const pack of [encode, encodeSegments]) {
        for (const index of [true, false]) {
            for (const value of [direct, indirect, map, set, regexp])
                assert.throws(() => pack(value, { index }), /circular reference/i);
        }
    }
});

test("extracts native Blob and File without reading segmented bytes", async () => {
    for (const value of [new Blob([new Uint8Array([0, 255])]), new File([new Uint8Array([0, 255])], "test.bin")]) {
        assert.throws(() => encode({ value }), /Blob requires/);
        const segments = encodeSegments({ value });
        assert.equal(segments.version, 5);
        assert.equal(segments.binaries[0], value);
        assert.deepEqual((await decodeSegmentsAsync(segments, { operators: true })).value, new Uint8Array([0, 255]));
        assert.deepEqual(decode(await encodeAsync({ value }), { operators: true }).value, new Uint8Array([0, 255]));
    }
});

test("versions normalized binary frames and validates legacy references", () => {
    assert.equal(encode({ a: 1 })[3], 3);
    assert.equal(encode({ a: new Date(0) })[3], 4);
    for (const index of [true, false]) {
        assert.equal(encode({ a: new Uint8Array([1]) }, { index })[3], 5);
        assert.equal(encodeSegments({ a: new Uint8Array([1]) }, { index }).version, 5);
    }
    for (const mode of [true, false, "binary"]) {
        const legacy = { json: '{"a":{"$binary":[0,2]}}', flags: 1, binaries: [new Uint8Array([1])] };
        const result = decodeSegments(legacy, { operators: mode });
        assert.deepEqual(mode === false ? result.$binary[0] : result.a, new Uint8Array([1]));
        for (const type of [-1, 1.5, 15, Number.MAX_SAFE_INTEGER + 1])
            assert.throws(() => decodeSegments({ ...legacy, json: JSON.stringify({ a: { $binary: [0, type] } }) }, { operators: mode }), /invalid legacy binary reference/);
        assert.throws(() => decodeSegments({ ...legacy, binaries: [] }, { operators: mode }), /missing binary sections/);
    }
});

test("validates complete binary reconstruction indexes in indexed binary frames", () => {
    const segments = encodeSegments({ bytes: new Uint8Array([1, 2, 3]) });
    const decoder = new TextDecoder();
    const entries = JSON.parse(decoder.decode(segments.index));
    const modes = [true, "binary"];

    for (const mode of [true, false, "binary"]) {
        assert.doesNotThrow(() => decodeSegments(segments, { operators: mode }));
        assert.doesNotThrow(() => decode(packedSegments(segments), { operators: mode }));
    }

    const badIndexes = [
        [],
        [entries[1][0], entries[1][0]],
        [[ ["missing"], "$binary" ]]
    ];

    for (const binaryEntries of badIndexes) {
        const malformed = setBinaryIndex(segments, binaryEntries);

        for (const mode of modes) {
            assert.throws(
                () => decodeSegments(malformed, { operators: mode }),
                /invalid binary reconstruction index/
            );
            assert.throws(
                () => decode(packedSegments(malformed), { operators: mode }),
                /invalid binary reconstruction index/
            );
        }
    }

    const invalidReference = {
        ...segments,
        json: segments.json.replace('"$binary":0', '"$binary":7')
    };
    const omittedInvalidReference = setBinaryIndex(invalidReference, []);

    for (const mode of [true, false, "binary"]) {
        assert.throws(
            () => decodeSegments(omittedInvalidReference, { operators: mode }),
            /invalid binary reference/
        );
        assert.throws(
            () => decode(packedSegments(omittedInvalidReference), { operators: mode }),
            /invalid binary reference/
        );
    }

    for (const mode of modes) {
        const unreferenced = {
            ...segments,
            json: '{"value":1}',
            index: new TextEncoder().encode(JSON.stringify([[], []]))
        };
        assert.throws(
            () => decodeSegments(unreferenced, { operators: mode }),
            /unreferenced binary section/
        );
        assert.throws(
            () => decode(packedSegments(unreferenced), { operators: mode }),
            /unreferenced binary section/
        );
    }

    const preservedWithBadIndex = setBinaryIndex(segments, []);
    assert.deepEqual(
        decodeSegments(preservedWithBadIndex, { operators: false }).$binary[0],
        new Uint8Array([1, 2, 3])
    );
});

test("validates binary indexes nested inside extended operators", () => {
    const segments = encodeSegments({
        map: new Map([["bytes", new Set([new Uint8Array([4, 5])])]])
    });
    const entries = JSON.parse(new TextDecoder().decode(segments.index));
    assert.equal(entries[1].length, 1);

    for (const mode of [true, "binary"]) {
        assert.throws(
            () => decodeSegments(setBinaryIndex(segments, []), { operators: mode }),
            /invalid binary reconstruction index/
        );
        assert.throws(
            () => decode(packedSegments(setBinaryIndex(segments, [])), { operators: mode }),
            /invalid binary reconstruction index/
        );
    }
});

test("sectionless binary marker checks cover escaped keys without rejecting literal data", () => {
    const encoder = new TextEncoder();
    const index = encoder.encode(JSON.stringify([[], []]));

    for (const [version, flags] of [[3, 1], [4, 3]]) {
        for (const key of ['"$binary"', '"\\u0024binary"']) {
            const segments = {
                version,
                flags,
                index: flags & 2 ? index : null,
                json: `{"value":{${key}:0}}`,
                binaries: []
            };

            for (const mode of [true, false, "binary"]) {
                assert.throws(
                    () => decodeSegments(segments, { operators: mode }),
                    /missing binary sections/
                );
                assert.throws(
                    () => decode(packedSegments(segments), { operators: mode }),
                    /missing binary sections/
                );
            }
        }
    }

    const literal = {
        text: '{"$binary":0}',
        escapedText: "\\u0024binary",
        operatorShapedData: { $binary: 0 },
        date: new Date(0)
    };
    const packed = encode(literal);
    const segmented = encodeSegments(literal);

    assert.deepEqual(decode(packed, { operators: true }), literal);
    assert.deepEqual(decodeSegments(segmented, { operators: true }), literal);
    assert.doesNotThrow(() => decode(packed, { operators: false }));
    assert.doesNotThrow(() => decode(packed, { operators: "binary" }));
});

test("enforces version-specific binary references through every decode path", () => {
    const original = encodeSegments({
        map: new Map([["bytes", new Set([new Uint8Array([6, 7])])]])
    });
    const legacyJSON = original.json.replaceAll('"$binary":0', '"$binary":[0,2]');
    const numericJSON = original.json;
    const legacyPair = { ...original, json: legacyJSON };

    for (const mode of [true, false, "binary"]) {
        for (const version of [3, 4]) {
            const legacy = {
                ...legacyPair,
                version,
                flags: version === 3 ? 1 : 3,
                index: version === 3 ? null : original.index
            };
            assert.doesNotThrow(() => decodeSegments(legacy, { operators: mode }));
            assert.doesNotThrow(() => decode(packedSegments(legacy), { operators: mode }));

            const normalized = {
                ...original,
                json: numericJSON,
                version,
                flags: version === 3 ? 1 : 3,
                index: version === 3 ? null : original.index
            };
            assert.throws(
                () => decodeSegments(normalized, { operators: mode }),
                /invalid binary reference for frame version/
            );
            assert.throws(
                () => decode(packedSegments(normalized), { operators: mode }),
                /invalid binary reference for frame version/
            );
        }

        const versionFiveLegacy = { ...legacyPair, version: 5 };
        assert.throws(
            () => decodeSegments(versionFiveLegacy, { operators: mode }),
            /invalid binary reference for frame version/
        );
        assert.throws(
            () => decode(packedSegments(versionFiveLegacy), { operators: mode }),
            /invalid binary reference for frame version/
        );

        const versionFiveWithoutSections = {
            version: 5,
            flags: 1,
            index: null,
            json: '{"value":1}',
            binaries: []
        };
        assert.throws(
            () => decodeSegments(versionFiveWithoutSections, { operators: mode }),
            /missing binary sections/
        );
        assert.throws(
            () => decode(packedSegments(versionFiveWithoutSections), { operators: mode }),
            /missing binary sections/
        );
    }

    for (const value of [original, legacyPair]) {
        const unversioned = { ...value };
        delete unversioned.version;
        unversioned.flags = 1;
        unversioned.index = null;

        for (const mode of [true, false, "binary"])
            assert.doesNotThrow(() => decodeSegments(unversioned, { operators: mode }));
    }

    for (const typeId of Array.from({ length: 15 }, (_, index) => index)) {
        const legacy = {
            ...legacyPair,
            json: legacyPair.json.replace('"$binary":[0,2]', `"$binary":[0,${typeId}]`),
            version: 4
        };

        for (const mode of [true, false, "binary"]) {
            assert.doesNotThrow(() => decodeSegments(legacy, { operators: mode }));
            assert.doesNotThrow(() => decode(packedSegments(legacy), { operators: mode }));
        }
    }
});
