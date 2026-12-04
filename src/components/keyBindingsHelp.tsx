import React, { Fragment, useEffect, useState } from "react"
import { Dialog, DialogContent, DialogTitle, IconButton } from "@mui/material"
import { Close } from "@mui/icons-material"
import { KEY_BINDING_SECTIONS } from "./keyBindings"
import { BindingKeys, BindingRow, HelpHint, Key, KeysSeparator, SectionTitle, Sections } from "./keyBindingsHelp.styled"

// Ctrl + Shift + A, or another chord doing the same thing after an "or".
const Chords: React.FC<{ chords: string[][] }> = ({ chords }) => <BindingKeys>
    {chords.map((chord, i) => <Fragment key={i}>
        {i > 0 && <KeysSeparator>or</KeysSeparator>}
        {chord.map((key, j) => <Fragment key={j}>
            {j > 0 && <KeysSeparator>+</KeysSeparator>}
            <Key>{key}</Key>
        </Fragment>)}
    </Fragment>)}
</BindingKeys>

// F1 opens (and closes) the list of every key binding (keyBindings.ts) on any
// screen, over the zoom window too. Its keys stay inside it: a "+" or "W"
// pressed while reading must not change the volume or the zoom behind it.
// Being a MUI Dialog (role="dialog"), it also pauses the grids' own keys.
export const KeyBindingsHelp: React.FC = () => {
    const [open, setOpen] = useState(false)
    const close = () => setOpen(false)

    useEffect(() => {
        const onKeyDown = (ev: KeyboardEvent) => {
            if (ev.key !== "F1" || ev.repeat) return
            ev.preventDefault()
            setOpen(isOpen => !isOpen)
        }
        window.addEventListener("keydown", onKeyDown)
        return () => window.removeEventListener("keydown", onKeyDown)
    }, [])

    // Esc is MUI's own (onClose); F1 closes here, since the window never sees it.
    const keepKeysInside = (ev: React.KeyboardEvent) => {
        ev.stopPropagation()
        if (ev.key !== "F1") return
        ev.preventDefault()
        if (!ev.repeat) close()
    }

    return <Dialog open={open} onClose={close} onKeyDown={keepKeysInside} maxWidth="lg" fullWidth scroll="paper"
        aria-labelledby="key-bindings-title">
        <DialogTitle id="key-bindings-title">
            Key bindings<HelpHint>F1 or Esc closes</HelpHint>
        </DialogTitle>
        <IconButton aria-label="Close" onClick={close} sx={{ position: "absolute", right: 8, top: 8 }}><Close /></IconButton>
        <DialogContent dividers>
            <Sections>
                {KEY_BINDING_SECTIONS.map(section => <section key={section.title}>
                    <SectionTitle>{section.title}</SectionTitle>
                    {section.bindings.map((binding, idx) => <BindingRow key={idx}>
                        <Chords chords={binding.chords} />
                        <span>{binding.action}</span>
                    </BindingRow>)}
                </section>)}
            </Sections>
        </DialogContent>
    </Dialog>
}
