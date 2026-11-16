import { ComponentChildren } from 'preact';
import { useSignal } from '@preact/signals';

interface Props {
  title: string;
  /* A render-prop child stays mounted when collapsed, to hide only part (tuck Touchstones, keep Convictions) */
  children: ComponentChildren | ((collapsed: boolean) => ComponentChildren);
  collapsible?: boolean;
  collapsedLabel?: string;
  legendTip?: string;
}

export function SectionBox({ title, children, collapsible, collapsedLabel, legendTip }: Props) {
  const collapsed = useSignal(false);
  const partial = typeof children === 'function';

  return (
    <fieldset class={`vamp-section ${collapsed.value && !partial ? 'vamp-section--collapsed' : ''}`}>
      <legend
        class={`vamp-section__legend ${collapsible ? 'vamp-section__legend--collapsible' : ''} ${legendTip ? 'vamp-section__legend--tip' : ''}`}
        title={legendTip}
        onClick={collapsible ? () => { collapsed.value = !collapsed.value; } : undefined}
      >
        {collapsed.value && collapsedLabel ? collapsedLabel : title}
      </legend>
      {partial
        ? (children as (c: boolean) => ComponentChildren)(collapsed.value)
        : (!collapsed.value && children)}
    </fieldset>
  );
}
