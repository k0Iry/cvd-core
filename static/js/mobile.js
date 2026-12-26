// Small-screen toolbar glue. Layout and folding live in app.css; this only
// spells out status tooltips (touch has none) while the More panel is open,
// and collapses the order book visually. The book panel's own `hidden` state,
// feed and rendering are never touched.
(() => {
    const byId = id => document.getElementById(id)
    const more = byId("bar-more"), moreBtn = byId("bar-more-btn"), details = byId("bar-details")
    const statuses = [["Page", "status"], ["Source", "source-state"], ["Series", "source-series"], ["Indicators", "plugin-state"], ["Quality", "quality-state"], ["Server", "page-source"]]
        .map(([name, id]) => [name, byId(id)])

    function renderDetails() {
        details.replaceChildren(...statuses.filter(([, el]) => el.textContent).flatMap(([name, el]) => {
            const term = document.createElement("dt"), value = document.createElement("dd")
            term.textContent = name
            value.textContent = el.textContent
            if (el.dataset.state) value.dataset.state = el.dataset.state
            if (el.title) {
                const note = document.createElement("small")
                note.textContent = el.title
                value.append(note)
            }
            return [term, value]
        }))
    }
    const watcher = new MutationObserver(renderDetails)
    more.addEventListener("toggle", event => {
        watcher.disconnect()
        if (event.newState !== "open") return
        renderDetails()
        for (const [, el] of statuses) watcher.observe(el, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["title", "data-state"] })
    })
    // Growing past the compact layout puts the settings back in the toolbar.
    window.addEventListener("resize", () => {
        if (typeof more.hidePopover === "function" && getComputedStyle(moreBtn).display === "none" && more.matches(":popover-open")) more.hidePopover()
    })

    const book = byId("book-panel"), bookToggle = byId("book-toggle")
    bookToggle.addEventListener("click", () => {
        const collapsed = book.toggleAttribute("data-collapsed")
        bookToggle.setAttribute("aria-expanded", String(!collapsed))
    })
})()
