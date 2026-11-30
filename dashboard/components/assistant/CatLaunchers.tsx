export type AssistantCat = 'wizard' | 'vinsmoke';

interface CatLaunchersProps {
  onSelect(cat: AssistantCat): void;
  activeCat?: AssistantCat | null;
}

const cats: Array<{ id: AssistantCat; name: string; title: string; image: string }> = [
  { id: 'wizard', name: 'Wizard', title: 'Orange wizard cat', image: '/assistant/wizard-cat.svg' },
  { id: 'vinsmoke', name: 'Mr. Vinsmoke', title: 'Black cat in a blue cape', image: '/assistant/vinsmoke-cat.svg' },
];

export function CatLaunchers({ onSelect, activeCat }: CatLaunchersProps) {
  return (
    <nav className="assistant-launchers" aria-label="Assistant cats">
      {cats.map((cat) => (
        <button
          key={cat.id}
          type="button"
          className={`assistant-launcher ${activeCat === cat.id ? 'assistant-launcher--active' : ''}`}
          aria-label={`Open ${cat.name} assistant`}
          aria-pressed={activeCat === cat.id}
          onClick={() => onSelect(cat.id)}
        >
          <img src={cat.image} alt="" aria-hidden="true" />
          <span>{cat.name}</span>
        </button>
      ))}
    </nav>
  );
}
