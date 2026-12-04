// The F1 key binding help: F1 opens and closes it, Esc closes it, and the keys
// pressed while it is open never reach the app's own window listeners.
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { KeyBindingsHelp } from "./keyBindingsHelp"
import { KEY_BINDING_SECTIONS } from "./keyBindings"

const dialog = () => screen.queryByRole("dialog")
const openHelp = () => fireEvent.keyDown(window, { key: "F1" })
const expectClosed = () => waitFor(() => expect(dialog()).toBeNull())

describe("KeyBindingsHelp", () => {
    it("is closed until F1, then lists every binding", () => {
        render(<KeyBindingsHelp />)
        expect(dialog()).toBeNull()
        openHelp()
        expect(screen.getByRole("dialog", { name: /key bindings/i })).toBeInTheDocument()
        for (const section of KEY_BINDING_SECTIONS) {
            expect(screen.getByText(section.title)).toBeInTheDocument()
            for (const binding of section.bindings) expect(screen.getByText(binding.action)).toBeInTheDocument()
        }
    })

    it("ignores a held F1 repeating", () => {
        render(<KeyBindingsHelp />)
        fireEvent.keyDown(window, { key: "F1", repeat: true })
        expect(dialog()).toBeNull()
    })

    it("closes on F1 again, on Esc and on the close button", async () => {
        render(<KeyBindingsHelp />)
        openHelp()
        fireEvent.keyDown(dialog()!, { key: "F1" })
        await expectClosed()

        openHelp()
        fireEvent.keyDown(dialog()!, { key: "Escape" })
        await expectClosed()

        openHelp()
        fireEvent.click(screen.getByRole("button", { name: "Close" }))
        await expectClosed()
    })

    it("keeps the keys pressed inside it away from the app", () => {
        const appKeys = jest.fn()
        window.addEventListener("keydown", appKeys)
        try {
            render(<KeyBindingsHelp />)
            openHelp()
            appKeys.mockClear()
            fireEvent.keyDown(dialog()!, { key: "+" })
            fireEvent.keyDown(dialog()!, { key: "w" })
            expect(appKeys).not.toHaveBeenCalled()
        } finally {
            window.removeEventListener("keydown", appKeys)
        }
    })
})

describe("KEY_BINDING_SECTIONS", () => {
    it("gives every binding at least one chord of named keys and an action", () => {
        for (const section of KEY_BINDING_SECTIONS) {
            expect(section.bindings.length).toBeGreaterThan(0)
            for (const binding of section.bindings) {
                expect(binding.action.trim()).not.toBe("")
                expect(binding.chords.length).toBeGreaterThan(0)
                for (const chord of binding.chords) {
                    expect(chord.length).toBeGreaterThan(0)
                    chord.forEach(key => expect(key.trim()).not.toBe(""))
                }
            }
        }
    })
})
