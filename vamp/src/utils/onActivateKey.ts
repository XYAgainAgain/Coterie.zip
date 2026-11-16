/* Enter or Space on the element itself; keys bubbling up from nested buttons are ignored */
export function onActivateKey(activate: () => void) {
  return (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    activate();
  };
}
