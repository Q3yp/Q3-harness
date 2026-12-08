import { T } from "gt-react";
import { ArrowLeftIcon, CheckIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

export interface MasterMarkdownEditorProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
  readonly saving: boolean;
  readonly submitDisabled?: boolean;
  readonly submitLabel?: ReactNode;
  readonly backLabel?: ReactNode;
  readonly pathLabel?: string;
  readonly rows?: number;
  readonly slugField?: {
    readonly label: ReactNode;
    readonly value: string;
    readonly onChange: (value: string) => void;
    readonly placeholder: string;
    readonly mono?: boolean;
  };
}

export function MasterMarkdownEditor(props: MasterMarkdownEditorProps) {
  return (
    <div className="space-y-3">
      {props.backLabel ? (
        <Button variant="ghost-muted" size="xs" onClick={props.onCancel}>
          <ArrowLeftIcon aria-hidden />
          <span>{props.backLabel}</span>
        </Button>
      ) : null}

      {props.pathLabel ? (
        <div className="font-mono text-2xs text-muted-foreground">{props.pathLabel}</div>
      ) : null}

      {props.slugField ? (
        <div className="space-y-1">
          <label className="block text-2xs font-medium text-muted-foreground">
            {props.slugField.label}
          </label>
          <Input
            size="compact"
            font={props.slugField.mono ? "mono" : "default"}
            value={props.slugField.value}
            onChange={(event) => props.slugField?.onChange(event.target.value)}
            placeholder={props.slugField.placeholder}
          />
        </div>
      ) : null}

      <Textarea
        size="sm"
        font="mono"
        rows={props.rows ?? 16}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
      />

      <div className="flex items-center justify-end gap-2">
        <Button variant="ghost-muted" size="xs" disabled={props.saving} onClick={props.onCancel}>
          <T>Cancel</T>
        </Button>
        <Button size="xs" disabled={props.saving || props.submitDisabled} onClick={props.onSubmit}>
          <CheckIcon aria-hidden />
          <span>{props.submitLabel ?? <T>Save</T>}</span>
        </Button>
      </div>
    </div>
  );
}
