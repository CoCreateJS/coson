
const MAGIC = [0x53, 0x42, 0x43, 3];
const OPERATORS = 1;
const INDEX = 2;
const MAX_DEPTH = 512;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const BufferType = globalThis.Buffer;

const operators = new Set([
    "$number",
    "$bigint",
    "$date",
    "$regexp",
    "$map",
    "$set",
    "$binary",
    "$string",
    "$literal"
]);

const own = (object, key) =>
    Object.prototype.hasOwnProperty.call(object, key);

const fail = message => {
    throw new TypeError(`COSON: ${message}`);
};

const special = value =>
    typeof value === "string" &&
    value.length <= 17 &&
    (
        value === "$undefined" ||
        value === "$nan" ||
        value === "$infinity" ||
        value === "$negativeInfinity"
    );

const define = (object, key, value) =>
    Object.defineProperty(object, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true
    });

function mark(state, key, value) {
    state.flags |= OPERATORS;
    return { [key]: value };
}

function token(state, value) {
    state.flags |= OPERATORS;
    return value;
}

function descriptor(object, key) {
    const property = Object.getOwnPropertyDescriptor(object, key);

    if (!property || !own(property, "value"))
        fail("accessors and sparse arrays are unsupported");

    return property.value;
}

function symbols(value) {
    for (const key of Object.getOwnPropertySymbols(value)) {
        if (Object.prototype.propertyIsEnumerable.call(value, key))
            fail("enumerable symbol key");
    }
}

function binary(value, state) {
    const bytes = !ArrayBuffer.isView(value)
        ? new Uint8Array(value)
        : new Uint8Array(
            value.buffer,
            value.byteOffset,
            value.byteLength
        );

    if (
        typeof SharedArrayBuffer !== "undefined" &&
        bytes.buffer instanceof SharedArrayBuffer
    ) {
        fail("shared buffers are unsupported");
    }

    const index = state.sections.length;

    state.sections.push({ bytes });

    return mark(state, "$binary", index);
}

function transform(value, state, depth = 0) {
    if (depth > MAX_DEPTH)
        fail("maximum depth exceeded");

    if (value === null)
        return null;

    switch (typeof value) {
        case "string":
            return special(value)
                ? mark(state, "$string", value)
                : value;

        case "boolean":
            return value;

        case "undefined":
            return token(state, "$undefined");

        case "number":
            if (Number.isNaN(value))
                return token(state, "$nan");

            if (value === Infinity)
                return token(state, "$infinity");

            if (value === -Infinity)
                return token(state, "$negativeInfinity");

            return Object.is(value, -0)
                ? mark(state, "$number", "-0")
                : value;

        case "bigint":
            return mark(state, "$bigint", value.toString());

        case "object":
            break;

        default:
            fail("unsupported value type");
    }

    if (state.seen.has(value))
        fail("circular reference");

    state.seen.add(value);

    try {
        const prototype = Object.getPrototypeOf(value);

        if (typeof Blob !== "undefined" && value instanceof Blob) {
            if (!state.allowBlob)
                fail("Blob requires encodeAsync or encodeSegments");

            const index = state.sections.length;
            state.sections.push({ bytes: value });
            return mark(state, "$binary", index);
        }

        if (prototype === ArrayBuffer.prototype || ArrayBuffer.isView(value))
            return binary(value, state);

        symbols(value);

        if (prototype === Date.prototype) {
            return mark(
                state,
                "$date",
                Number.isNaN(value.getTime())
                    ? null
                    : value.getTime()
            );
        }

        if (prototype === RegExp.prototype) {
            return mark(state, "$regexp", [
                value.source,
                value.flags,
                transform(value.lastIndex, state, depth + 1)
            ]);
        }

        if (prototype === Map.prototype) {
            const entries = [];

            for (const [key, item] of value) {
                entries.push([
                    transform(key, state, depth + 1),
                    transform(item, state, depth + 1)
                ]);
            }

            return mark(state, "$map", entries);
        }

        if (prototype === Set.prototype) {
            const entries = [];

            for (const item of value)
                entries.push(transform(item, state, depth + 1));

            return mark(state, "$set", entries);
        }

        const keys = Object.keys(value);

        if (own(value, "toJSON")) {
            const hook = descriptor(value, "toJSON");

            if (typeof hook === "function")
                fail("custom toJSON is unsupported");
        }

        if (Array.isArray(value)) {
            if (
                prototype !== Array.prototype ||
                keys.length !== value.length ||
                "toJSON" in Array.prototype
            ) {
                fail("unsupported array shape");
            }

            let result;

            for (let i = 0; i < value.length; i++) {
                if (keys[i] !== String(i))
                    fail("sparse array or extra array property");

                const original = descriptor(value, i);
                const item = transform(original, state, depth + 1);

                if (!result && !Object.is(original, item)) {
                    result = new Array(value.length);

                    for (let j = 0; j < i; j++)
                        result[j] = value[j];
                }

                if (result)
                    result[i] = item;
            }

            return result || value;
        }

        if (
            prototype !== Object.prototype &&
            prototype !== null
        ) {
            fail("unsupported prototype");
        }

        if (
            prototype === Object.prototype &&
            "toJSON" in Object.prototype
        ) {
            fail("inherited toJSON");
        }

        const literal =
            keys.length === 1 &&
            operators.has(keys[0]);

        let result;

        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            const original = descriptor(value, key);
            const item = transform(original, state, depth + 1);

            if (literal)
                return mark(state, "$literal", [[key, item]]);

            if (!result && !Object.is(original, item)) {
                result = Object.create(null);

                for (let j = 0; j < i; j++)
                    result[keys[j]] = value[keys[j]];
            }

            if (result)
                result[key] = item;
        }

        return result || value;
    } finally {
        state.seen.delete(value);
    }
}

/*
 * Identify reconstruction operators.
 */

function operator(value) {
    if (special(value))
        return value;

    if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value)
    ) {
        return null;
    }

    const keys = Object.keys(value);

    return keys.length === 1 && operators.has(keys[0])
        ? keys[0]
        : null;
}

/*
 * Generate reconstruction paths on the sender.
 *
 * Full reconstruction indexes outermost operators.
 * Binary reconstruction indexes every binary reference,
 * including those nested inside other operators.
 */

function collectIndex(value, onBinaryReference) {
    const full = [];
    const binary = [];
    const path = [];

    function visit(value, covered = false) {
        const key = operator(value);

        if (key && !covered)
            full.push([path.slice(), key]);

        if (key === "$binary") {
            binary.push([path.slice(), key]);
            onBinaryReference?.(value.$binary);
            return;
        }

        if (key) {
            const argument = value[key];

            if (
                key === "$map" ||
                key === "$set" ||
                key === "$regexp" ||
                key === "$literal"
            ) {
                path.push(key);

                if (key === "$map") {
                    for (let i = 0; i < argument.length; i++) {
                        path.push(i, 0);
                        visit(argument[i][0], true);
                        path.pop();

                        path.push(1);
                        visit(argument[i][1], true);
                        path.pop();
                        path.pop();
                    }
                } else if (key === "$set") {
                    for (let i = 0; i < argument.length; i++) {
                        path.push(i);
                        visit(argument[i], true);
                        path.pop();
                    }
                } else if (key === "$regexp") {
                    path.push(2);
                    visit(argument[2], true);
                    path.pop();
                } else {
                    path.push(0, 1);
                    visit(argument[0][1], true);
                    path.pop();
                    path.pop();
                }

                path.pop();
            }

            return;
        }

        if (!value || typeof value !== "object")
            return;

        if (Array.isArray(value)) {
            for (let i = 0; i < value.length; i++) {
                path.push(i);
                visit(value[i], covered);
                path.pop();
            }
        } else {
            for (const key of Object.keys(value)) {
                path.push(key);
                visit(value[key], covered);
                path.pop();
            }
        }
    }

    visit(value);

    return [full, binary];
}

function validateBinaryIndex(value, entries, sections, version) {
    const referenced = new Set();
    const expected = collectIndex(
        value,
        argument => referenced.add(binaryIndex(argument, sections, version))
    )[1];

    if (referenced.size !== sections.length)
        fail("unreferenced binary section");

    if (expected.length !== entries.length)
        fail("invalid binary reconstruction index");

    const remaining = new Set(
        expected.map(entry => JSON.stringify(entry))
    );

    for (const entry of entries) {
        if (!remaining.delete(JSON.stringify(entry)))
            fail("invalid binary reconstruction index");
    }
}

function varSize(value) {
    let size = 1;

    while (value >= 128) {
        value = Math.floor(value / 128);
        size++;
    }

    return size;
}

function writeVar(output, offset, value) {
    while (value >= 128) {
        output[offset++] = (value % 128) | 128;
        value = Math.floor(value / 128);
    }

    output[offset++] = value;

    return offset;
}

/*
 * Binary references are reserved within a prepared binary envelope.
 *
 * Only visit application-value positions, not scalar operator arguments
 * (for example, regexp source strings and literal property names).
 *
 * Copy on write: encoding never modifies the caller's object.
 */

const objectMethods = new Set([
    "db.object.create",
    "db.object.read",
    "db.object.update",
    "db.object.delete"
]);

function hasObjectScope(value) {
    return Boolean(
        value &&
        typeof value === "object" &&
        objectMethods.has(value.execute ?? value.method)
    );
}

function binaryOwnerGroups(value, includeUnpreparedUpdates = false) {
    if (!hasObjectScope(value))
        return [{ key: null, value, array: false, owners: [{ owner: value }] }];

    const operation = value.execute ?? value.method;
    const groups = [{ key: "object", value: value.object }];

    if (operation === "db.object.update")
        groups.push({ key: "$update", value: value.$update });

    return groups.map(group => {
        const array = Array.isArray(group.value);
        const values = array ? group.value : [group.value];
        const owners = [];

        for (let index = 0; index < values.length; index++) {
            const owner = values[index];

            if (group.key === "$update" && !includeUnpreparedUpdates &&
                (!owner || typeof owner !== "object" || !own(owner, "$binary")))
                continue;

            owners.push({ owner, index: array ? index : null });
        }

        return { ...group, array, owners };
    });
}

function replaceBinaryOwners(value, groups, results) {
    if (groups[0]?.key === null)
        return results.get(groups[0].owners[0]) ?? value;

    let output;

    for (const group of groups) {
        const changed = group.owners.some(entry =>
            results.has(entry) && !Object.is(results.get(entry), entry.owner)
        );

        if (!changed)
            continue;

        const byIndex = new Map(group.owners.map(entry => [entry.index, entry]));
        const owners = group.array
            ? group.value.map((owner, index) => {
                const entry = byIndex.get(index);
                return results.get(entry) ?? owner;
            })
            : results.get(group.owners[0]) ?? group.value;

        output ??= { ...value };
        output[group.key] = owners;
    }

    return output || value;
}

function mapBinaryValues(value, replace, depth = 0) {
    if (depth > MAX_DEPTH)
        fail("maximum depth exceeded");

    const result = replace(value);

    if (!Object.is(result, value))
        return result;

    if (!value || typeof value !== "object")
        return value;

    const key = operator(value);
    const next = item => mapBinaryValues(item, replace, depth + 1);

    if (key === "$regexp") {
        const argument = value[key];
        const item = next(argument[2]);

        return Object.is(item, argument[2])
            ? value
            : { [key]: [argument[0], argument[1], item] };
    }

    if (key === "$literal") {
        const argument = value[key];
        const item = next(argument[0][1]);

        return Object.is(item, argument[0][1])
            ? value
            : { [key]: [[argument[0][0], item]] };
    }

    if (key && key !== "$map" && key !== "$set")
        return value;

    let output;

    for (const property of Object.keys(value)) {
        const original = value[property];
        const item = next(original);

        if (!Object.is(item, original)) {
            if (!output)
                output = Array.isArray(value)
                    ? value.slice()
                    : { ...value };

            define(output, property, item);
        }
    }

    return output || value;
}

/*
 * Repackage an already prepared representation for transportation.
 *
 * Extract raw sections from the root $binary array,
 * restore only wire binary markers, and leave every
 * other operator untouched.
 */

function prepareObjectBinary(owner, state) {
    if (!owner || typeof owner !== "object" || Array.isArray(owner))
        return owner;

    const entries = owner.$binary;
    const prepared = own(owner, "$binary") && Array.isArray(entries);
    const structured = prepared ? { ...owner } : owner;

    if (prepared)
        delete structured.$binary;

    const start = state.sections.length;
    const visited = new Set();

    const transformed = mapBinaryValues(structured, item => {
        if (operator(item) !== "$binary")
            return item;

        const index = item.$binary;

        if (!prepared || !Number.isSafeInteger(index) ||
            index < 0 || index >= entries.length)
            fail("invalid object binary reference");

        visited.add(index);
        return { $binary: start + index };
    });

    if (!prepared)
        return owner;

    if (visited.size !== entries.length)
        fail("unreferenced object binary section");

    for (const entry of entries) {
        if (typeof Blob !== "undefined" && entry instanceof Blob) {
            if (!state.allowBlob)
                fail("Blob requires encodeAsync or encodeSegments");
            state.sections.push({ bytes: entry });
            continue;
        }

        if (!(entry instanceof Uint8Array))
            fail("invalid binary entry");

        if (typeof SharedArrayBuffer !== "undefined" &&
            entry.buffer instanceof SharedArrayBuffer)
            fail("shared buffers are unsupported");

        state.sections.push({ bytes: entry });
    }

    return transformed;
}

function prepareBinary(value, state) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return value;

    const groups = binaryOwnerGroups(value);
    const owners = groups.flatMap(group => group.owners);
    const ownerSet = new Set(owners.map(entry => entry.owner));

    mapBinaryValues(value, item => {
        if (ownerSet.has(item) && item && typeof item === "object")
            return null;
        if (operator(item) === "$binary")
            fail("binary reference outside CRUD object scope");
        return item;
    });

    const results = new Map(owners.map(entry => [
        entry,
        prepareObjectBinary(entry.owner, state)
    ]));

    return replaceBinaryOwners(value, groups, results);
}

/*
 * Encode
 *
 * operators: true
 *     Convert native JavaScript values into CoSON operators.
 *     Extract binary values and generate the transport frame.
 *
 * operators: false
 *     Preserve existing CoSON operators.
 *     Extract the root $binary entries.
 *     Package the representation for transportation.
 *
 * index: false
 *     Disable reconstruction index generation.
 */

function preparePacked(value, options, allowBlob = false) {
    const state = {
        allowBlob,
        flags: 0,
        sections: [],
        seen: new WeakSet()
    };

    const mode = options?.operators ?? true;

    if (mode !== true && mode !== false)
        fail("invalid operators mode");

    const transformed = mode
        ? transform(value, state)
        : prepareBinary(value, state);

    let entries;

    if (!mode) {
        // Input is already operator-form data.
        // Inspect only to generate frame flags and indexes.
        // Never apply native type conversion.

        entries = collectIndex(transformed);

        if (entries[0].length)
            state.flags |= OPERATORS;

        if (entries[1].length && !state.sections.length)
            fail("missing binary sections");
    }

    const index =
        state.flags && options?.index !== false
            ? encoder.encode(
                JSON.stringify(
                    entries || collectIndex(transformed)
                )
            )
            : null;

    if (index)
        state.flags |= INDEX;

    return { state, index, json: JSON.stringify(transformed) };
}

export function encode(value, options) {
    return pack(preparePacked(value, options));
}

export async function encodeAsync(value, options) {
    const prepared = preparePacked(value, options, true);

    for (const section of prepared.state.sections) {
        if (typeof Blob !== "undefined" && section.bytes instanceof Blob)
            section.bytes = new Uint8Array(await section.bytes.arrayBuffer());
    }

    return pack(prepared);
}

function pack({ state, index, json }) {
    const structured = BufferType
        ? null
        : encoder.encode(json);

    const length = structured
        ? structured.length
        : BufferType.byteLength(json, "utf8");

    const sections = state.sections;

    const start =
        MAGIC.length +
        1 +
        varSize(length) +
        varSize(sections.length);

    let size =
        start +
        length +
        (index ? varSize(index.length) + index.length : 0);

    for (const section of sections)
        size += varSize(section.bytes.length) + 1 + section.bytes.length;

    const output = new Uint8Array(size);

    output.set(MAGIC);

    if (sections.length)
        output[3] = 5;
    else if (index)
        output[3] = 4;

    output[4] = state.flags;

    let offset = writeVar(output, 5, length);

    offset = writeVar(output, offset, sections.length);

    if (index) {
        offset = writeVar(output, offset, index.length);

        output.set(index, offset);

        offset += index.length;
    }

    if (structured) {
        output.set(structured, offset);
    } else {
        const written = BufferType.from(
            output.buffer,
            output.byteOffset,
            output.byteLength
        ).write(json, offset, length, "utf8");

        if (written !== length)
            fail("UTF-8 length mismatch");
    }

    offset += length;

    for (const section of sections) {
        offset = writeVar(
            output,
            offset,
            section.bytes.length
        );

        output[offset++] = 0;

        output.set(section.bytes, offset);

        offset += section.bytes.length;
    }

    return output;
}

/*
 * Read and validate the envelope.
 *
 * Supports indexed and unindexed frames.
 */

function frame(input) {
    if (!(input instanceof Uint8Array))
        fail("expected Uint8Array");

    const bytes = new Uint8Array(
        input.buffer,
        input.byteOffset,
        input.byteLength
    );

    let offset = 0;

    function byte() {
        if (offset >= bytes.length)
            fail("truncated frame");

        return bytes[offset++];
    }

    function uint() {
        let value = 0;
        let factor = 1;

        for (let i = 0; i < 8; i++) {
            const part = byte();

            value += (part & 127) * factor;

            if (!Number.isSafeInteger(value))
                fail("invalid integer");

            if (part < 128) {
                if (i && !part)
                    fail("noncanonical integer");

                return value;
            }

            factor *= 128;
        }

        fail("invalid integer");
    }

    function read(length) {
        if (length > bytes.length - offset)
            fail("truncated section");

        const result = bytes.subarray(
            offset,
            offset + length
        );

        offset += length;

        return result;
    }

    for (let i = 0; i < 3; i++) {
        if (byte() !== MAGIC[i])
            fail("unsupported frame magic");
    }

    const version = byte();

    if (version !== 3 && version !== 4 && version !== 5)
        fail("unsupported frame version");

    const flags = byte();

    if (
        (flags & ~(version >= 4
            ? OPERATORS | INDEX
            : OPERATORS)) ||
        ((flags & INDEX) && !(flags & OPERATORS))
    ) {
        fail("unknown flags");
    }

    const length = uint();
    const count = uint();
    if (version === 5 && !count)
        fail("missing binary sections");

    const index = flags & INDEX
        ? read(uint())
        : null;

    const structured = read(length);

    if (
        count > Math.floor((bytes.length - offset) / 2) ||
        (count && !flags)
    ) {
        fail("invalid section count");
    }

    const sections = new Array(count);

    for (let i = 0; i < count; i++) {
        const length = uint();
        const padding = byte();

        if (padding > 7)
            fail("invalid padding");

        for (let j = 0; j < padding; j++) {
            if (byte())
                fail("nonzero padding");
        }

        sections[i] = read(length);
    }

    if (offset !== bytes.length)
        fail("trailing bytes");

    return {
        version,
        flags,
        structured,
        sections,
        index
    };
}

/*
 * Restore native binary values.
 */

function binaryIndex(argument, sections, version) {
    if ((version === 5 && Array.isArray(argument)) ||
        ((version === 3 || version === 4) && !Array.isArray(argument)))
        fail("invalid binary reference for frame version");
    let index = argument;

    // Validate historical type IDs without reconstructing their types.
    if (Array.isArray(argument)) {
        const type = argument[1];
        if (argument.length !== 2 || !Number.isInteger(type) ||
            type < 0 || type > 14)
            fail("invalid legacy binary reference");
        index = argument[0];
    }

    if (!Number.isSafeInteger(index) || index < 0 || index >= sections.length)
        fail("invalid binary reference");

    return index;
}

function restoreBinary(argument, sections, version) {
    return sections[binaryIndex(argument, sections, version)];
}

/*
 * Recursive reconstruction.
 *
 * Used for unindexed frames and nested operator arguments.
 */

function reconstruct(value, sections, depth = 0, version) {
    if (depth > MAX_DEPTH)
        fail("maximum depth exceeded");

    if (value === "$undefined")
        return undefined;

    if (value === "$nan")
        return NaN;

    if (value === "$infinity")
        return Infinity;

    if (value === "$negativeInfinity")
        return -Infinity;

    if (value === null || typeof value !== "object")
        return value;

    const next = item =>
        reconstruct(item, sections, depth + 1, version);

    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++)
            value[i] = next(value[i]);

        return value;
    }

    const keys = Object.keys(value);

    if (keys.length === 1 && operators.has(keys[0])) {
        const argument = value[keys[0]];

        switch (keys[0]) {
            case "$string":
                if (
                    typeof argument !== "string" ||
                    !special(argument)
                ) {
                    fail("invalid string escape");
                }

                return argument;

            case "$number":
                if (argument !== "-0")
                    fail("invalid number");

                return -0;

            case "$bigint":
                if (
                    typeof argument !== "string" ||
                    !/^-?(0|[1-9]\d*)$/.test(argument)
                ) {
                    fail("invalid bigint");
                }

                return BigInt(argument);

            case "$date":
                if (
                    argument !== null &&
                    !Number.isSafeInteger(argument)
                ) {
                    fail("invalid date");
                }

                return new Date(
                    argument === null ? NaN : argument
                );

            case "$regexp": {
                if (
                    !Array.isArray(argument) ||
                    argument.length !== 3 ||
                    typeof argument[0] !== "string" ||
                    typeof argument[1] !== "string"
                ) {
                    fail("invalid regexp");
                }

                const result = new RegExp(
                    argument[0],
                    argument[1]
                );

                result.lastIndex = next(argument[2]);

                return result;
            }

            case "$binary":
                return restoreBinary(argument, sections, version);

            case "$map": {
                if (!Array.isArray(argument))
                    fail("invalid map");

                const result = new Map();

                for (const entry of argument) {
                    if (
                        !Array.isArray(entry) ||
                        entry.length !== 2
                    ) {
                        fail("invalid map entry");
                    }

                    result.set(
                        next(entry[0]),
                        next(entry[1])
                    );
                }

                return result;
            }

            case "$set": {
                if (!Array.isArray(argument))
                    fail("invalid set");

                const result = new Set();

                for (const item of argument)
                    result.add(next(item));

                return result;
            }

            case "$literal": {
                if (
                    !Array.isArray(argument) ||
                    argument.length !== 1 ||
                    !Array.isArray(argument[0]) ||
                    argument[0].length !== 2 ||
                    !operators.has(argument[0][0])
                ) {
                    fail("invalid literal");
                }

                const result = {};

                define(
                    result,
                    argument[0][0],
                    next(argument[0][1])
                );

                return result;
            }
        }
    }

    for (const key of keys)
        value[key] = next(value[key]);

    return value;
}

/*
 * Indexed reconstruction.
 *
 * Accesses known paths without traversing unrelated properties.
 */

function applyIndex(value, entries, sections, binaryOnly, version) {
    if (!Array.isArray(entries))
        fail("invalid reconstruction index");

    for (const entry of entries) {
        if (
            !Array.isArray(entry) ||
            entry.length !== 2 ||
            !Array.isArray(entry[0])
        ) {
            fail("invalid reconstruction entry");
        }

        const [path, key] = entry;

        if (
            path.length > MAX_DEPTH * 4 ||
            (binaryOnly && key !== "$binary")
        ) {
            fail("invalid reconstruction path");
        }

        let parent;
        let target = value;

        for (const part of path) {
            if (
                !(
                    typeof part === "string" ||
                    (Number.isSafeInteger(part) && part >= 0)
                ) ||
                !target ||
                typeof target !== "object" ||
                !own(target, part)
            ) {
                fail("invalid reconstruction path");
            }

            parent = target;
            target = target[part];
        }

        if (operator(target) !== key || !key)
            fail("invalid indexed operator");

        const restored = binaryOnly
            ? restoreBinary(target.$binary, sections, version)
            : reconstruct(target, sections, 0, version);

        if (path.length)
            define(parent, path[path.length - 1], restored);
        else
            value = restored;
    }

    return value;
}

/*
 * Prepare the non-reconstructed binary envelope.
 *
 * Converts encoded binary operators:
 *
 *     { $binary: 0 }
 *
 * Into owner-local direct references:
 *
 *     { $binary: 0 }
 *
 * And attaches byte descriptors to each owner:
 *
 *     $binary: [bytes]
 *
 * CRUD object scopes remain inside the original message envelope.
 * No native application values are reconstructed.
 */

function preserveObjectBinary(value, sections, owner, ownerBySection, version) {
    const entries = [];
    const localByGlobal = new Map();
    const visited = new Set();
    let references = 0;
    let transformed;

    transformed = mapBinaryValues(value, item => {
        // A binary reference belongs to exactly one object. Reusing a
        // transport section across different owners is ambiguous.

        const key = operator(item);

        if (key !== "$binary")
            return item;

        const index = binaryIndex(item.$binary, sections, version);

        const claimedBy = ownerBySection.get(index);

        if (claimedBy && claimedBy !== owner)
            fail("binary section is shared between objects");

        ownerBySection.set(index, owner);

        let localIndex = localByGlobal.get(index);

        if (localIndex === undefined) {
            localIndex = entries.length;
            localByGlobal.set(index, localIndex);
            entries.push(sections[index]);
        }

        visited.add(index);
        references++;

        return { $binary: localIndex };
    });

    return { value: transformed, entries, visited, references };
}

function preserveBinary(value, sections, version) {
    if (!sections.length)
        return value;

    if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        operator(value)
    ) {
        fail("binary envelope must be an object");
    }

    const ownerBySection = new Map();
    const groups = binaryOwnerGroups(value, true);
    const owners = groups.flatMap(group => group.owners);
    const ownerResults = new Map();
    const ownerSet = new Set(owners.map(entry => entry.owner));
    const visited = new Set();
    let references = 0;

    for (const entry of owners) {
        const owner = entry.owner;

        if (!owner || typeof owner !== "object" || Array.isArray(owner))
            continue;

        const result = preserveObjectBinary(owner, sections, entry, ownerBySection, version);

        if (result.references) {
            if (own(owner, "$binary"))
                fail("object binary property conflict");

            define(result.value, "$binary", result.entries);
            ownerResults.set(entry, result.value);
            references += result.references;

            for (const index of result.visited)
                visited.add(index);
        }
    }

    if (!references || visited.size !== sections.length)
        fail("unreferenced or unowned binary section");

    let transformed = value;

    if (hasObjectScope(value)) {
        // Validate the original envelope outside its object owners.
        mapBinaryValues(value, item => {
            if (ownerSet.has(item))
                return null;
            if (operator(item) === "$binary")
                fail("binary value outside CRUD object scope");
            return item;
        });

        return replaceBinaryOwners(value, groups, ownerResults);
    }

    return replaceBinaryOwners(value, groups, ownerResults);
}

/*
 * Decode
 *
 * operators: true
 *     Restore native JavaScript values.
 *
 * operators: "binary"
 *     Restore binary values only.
 *
 * operators: false
 *     Preserve encoded operators.
 *     Replace binary operators with owner-local index references.
 *     Attach raw binary sections to each owner’s $binary collection.
 *
 * The previous reconstruct option remains supported
 * for backward compatibility.
 */

export function decode(bytes, options) {
    return decodeParts(frame(bytes), options);
}

function decodeParts({ version, flags, structured, sections, index }, options) {
    const mode =
        options?.operators ??
        options?.reconstruct ??
        false;

    if (
        mode !== true &&
        mode !== false &&
        mode !== "binary"
    ) {
        fail("invalid operators mode");
    }

    const json = decoder.decode(structured);
    const value = JSON.parse(json);

    // Ordinary extended values do not need a second discovery traversal.
    // Only inspect sectionless payloads that could contain a binary marker.
    if (!sections.length && (flags & OPERATORS) &&
        (json.includes('"$binary"') || json.includes('\\u')) && collectIndex(value)[1].length)
        fail("missing binary sections");

    // Preserve the encoded representation.

    if (mode === false)
        return preserveBinary(value, sections, version);

    // Native JSON fast path.

    if (!(flags & OPERATORS))
        return value;

    // Automatically use the reconstruction index.

    if (index) {
        const entries = JSON.parse(
            decoder.decode(index)
        );

        if (
            !Array.isArray(entries) ||
            entries.length !== 2 ||
            !entries.every(Array.isArray)
        ) {
            fail("invalid index");
        }

        if (sections.length)
            validateBinaryIndex(value, entries[1], sections, version);

        return applyIndex(
            value,
            entries[mode === "binary" ? 1 : 0],
            sections,
            mode === "binary",
            version
        );
    }

    // Binary-only fallback for unindexed frames.

    if (mode === "binary") {
        return sections.length
            ? applyIndex(
                value,
                collectIndex(value)[1],
                sections,
                true,
                version
            )
            : value;
    }

    // Full recursive reconstruction fallback.

    return reconstruct(value, sections, 0, version);
}

/** Encode CoSON as readable structured JSON plus independently transferable binary sections. */
export function encodeSegments(value, options) {
    const state = { flags: 0, sections: [], seen: new WeakSet(), allowBlob: true };
    const mode = options?.operators ?? true;
    if (mode !== true && mode !== false) fail("invalid operators mode");
    const transformed = mode ? transform(value, state) : prepareBinary(value, state);
    let entries;
    if (!mode) {
        entries = collectIndex(transformed);
        if (entries[0].length) state.flags |= OPERATORS;
        if (entries[1].length && !state.sections.length) fail("missing binary sections");
    }
    const index = state.flags && options?.index !== false
        ? encoder.encode(JSON.stringify(entries || collectIndex(transformed)))
        : null;
    if (index) state.flags |= INDEX;
    const json = JSON.stringify(transformed);
    return {
        json,
        version: state.sections.length ? 5 : index ? 4 : 3,
        flags: state.flags,
        index,
        binaries: state.sections.map(section => section.bytes)
    };
}

function toCoSONBytes(value) {
    if (value instanceof Uint8Array) {
        return Object.getPrototypeOf(value) === Uint8Array.prototype
            ? value
            : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    fail("CoSON segment must be binary");
}

/** Reassemble segmented CoSON bytes and decode using the standard operator policy. */
export function decodeSegments(segments, options) {
    if (!segments || typeof segments.json !== "string" || !Array.isArray(segments.binaries))
        fail("invalid CoSON segments");
    const index = segments.index == null ? null : toCoSONBytes(segments.index);
    const sections = segments.binaries.map(value => {
        const bytes = toCoSONBytes(value);
        return bytes;
    });
    const version = segments.version;
    if (version === 5 && !sections.length)
        fail("missing binary sections");
    if (version !== undefined && version !== 3 && version !== 4 && version !== 5)
        fail("unsupported segment version");
    const flags = segments.flags;
    if (version === 3 && (flags & INDEX))
        fail("invalid CoSON segment flags");
    if (!Number.isInteger(flags) || flags < 0 || flags > 3 || Boolean(flags & INDEX) !== Boolean(index))
        fail("invalid CoSON segment flags");
    return decodeParts({ version, flags, structured: encoder.encode(segments.json), sections, index }, options);
}

/** Decode segmented input containing Blob sections without interpreting their content. */
export async function decodeSegmentsAsync(segments, options) {
    if (!segments || !Array.isArray(segments.binaries))
        fail("invalid CoSON segments");

    const binaries = await Promise.all(segments.binaries.map(async value =>
        typeof Blob !== "undefined" && value instanceof Blob
            ? new Uint8Array(await value.arrayBuffer())
            : value
    ));

    return decodeSegments({ ...segments, binaries }, options);
}
