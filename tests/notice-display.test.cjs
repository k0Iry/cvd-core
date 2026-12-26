const { test } = require("node:test")
const assert = require("node:assert/strict")
const { harness } = require("./app-harness.cjs")

const LIMIT = 160
const find = (node, name) => node.className === name ? node : (node.children ?? []).map(c => find(c, name)).find(Boolean)

// Sets a notice and returns its state, checking the menu shows the same text.
function notify(h, kind, text) {
    h.run(`setImportNotice(${JSON.stringify(kind)}, ${JSON.stringify(text)})`)
    const notice = h.run("({ ...importNotice })")
    const shown = find(h.run("pluginMenuEl"), "plugin-menu-notice")
    assert.equal(shown.textContent, notice.text)
    assert.equal(shown.dataset.kind, kind)
    return notice
}

test("long file names are shortened in the middle, keeping the action, extension and reason", () => {
    const h = harness()
    // Astral characters count once each and must never be cut in half.
    for (const name of [`Quarterly volume study ${"a".repeat(300)}.wasm`, `Quarterly volume study ${"📈".repeat(300)}.wasm`]) {
        for (const [kind, text, head, tail] of [
            ["busy", `Checking ${name}…`, "Checking Quarterly", ".wasm…"],
            ["error", `${name}: file is not a WebAssembly module`, "Quarterly", ".wasm: file is not a WebAssembly module"],
        ]) {
            const seq = h.run("importNotice.seq")
            const notice = notify(h, kind, text)
            assert.ok([...notice.text].length <= LIMIT, `${[...notice.text].length} code points`)
            assert.ok(notice.text.startsWith(head), notice.text)
            assert.ok(notice.text.endsWith(tail), notice.text)
            assert.ok(notice.text.slice(head.length, -tail.length).includes("…"), "ellipsis marks the cut")
            assert.ok(notice.text.isWellFormed(), "no split surrogate pair")
            assert.equal(notice.kind, kind)
            assert.equal(notice.seq, seq + 1)
        }
    }
})

test("notices within the limit are shown unchanged", () => {
    const h = harness()
    for (const text of ["Removed Flow", "📈".repeat(LIMIT)]) {
        const seq = h.run("importNotice.seq")
        const notice = notify(h, "ok", text)
        assert.equal(notice.text, text)
        assert.equal(notice.kind, "ok")
        assert.equal(notice.seq, seq + 1)
    }
})
