import { useInput } from 'ink';
import TextInput from 'ink-text-input';

/** A one-line input that also hears esc — what a small prompt popup needs and TextInput alone lacks. */
export function PromptInput(props: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: (v: string) => void;
  onCancel: () => void;
  placeholder?: string;
}) {
  useInput((_input, key) => {
    if (key.escape) props.onCancel();
  });
  return <TextInput value={props.value} onChange={props.onChange} onSubmit={props.onSubmit} placeholder={props.placeholder} />;
}
