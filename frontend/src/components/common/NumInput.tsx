// A number input that can be edited freely: while focused it shows what is
// typed (empty, "-", "0." …) and hands the number to onChange on Enter or
// blur; left empty or invalid it goes back to the stored value. Arrow keys
// and the spinner apply at once. Focus selects the number to type over it.

import { useState, type ChangeEvent, type InputHTMLAttributes } from 'react'

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value'> & {
  value: number | string | null | undefined
}

const isNumber = (text: string) => text.trim() !== '' && Number.isFinite(Number(text))

export function NumInput({ value, onChange, onBlur, onFocus, onKeyDown, ...rest }: Props) {
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <input
      {...rest}
      type="number"
      value={draft ?? value ?? ''}
      onFocus={(e) => {
        e.target.select()
        onFocus?.(e)
      }}
      onChange={(e) => {
        const typed = Boolean((e.nativeEvent as InputEvent).inputType)
        if (typed) setDraft(e.target.value)
        else if (isNumber(e.target.value)) {
          setDraft(null)
          onChange?.(e)
        }
      }}
      onBlur={(e) => {
        if (draft !== null && isNumber(draft)) onChange?.(e as unknown as ChangeEvent<HTMLInputElement>)
        setDraft(null)
        onBlur?.(e)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
        onKeyDown?.(e)
      }}
    />
  )
}
