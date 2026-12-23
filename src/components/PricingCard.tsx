import React from "react";

export interface PricingCardAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}

interface PricingCardProps {
  planName: string;
  price: string;
  /** Contains "{replies}", which is replaced by the emphasized highlightedCount. */
  description: string;
  highlightedCount: string;
  features: string[];
  /** Set = highlighted card. */
  badge?: string;
  /** Without it, the card has no button. */
  action?: PricingCardAction;
}

const COUNT_PLACEHOLDER = "{replies}";

const PricingCard: React.FC<PricingCardProps> = ({
  planName,
  price,
  description,
  highlightedCount,
  features,
  badge,
  action,
}) => {
  const [beforeCount, afterCount] = description.split(COUNT_PLACEHOLDER);

  return (
    <div
      className={`relative flex h-full flex-col rounded-2xl bg-[#15192a]/80 backdrop-blur-lg p-8 shadow-2xl ${
        badge ? "border-2 border-[#f3aacb]" : "border border-white/10"
      }`}
    >
      {badge && (
        <span className="absolute top-0 right-0 bg-[#f3aacb] text-[#334269] text-xs font-bold px-3 py-1 rounded-bl-lg rounded-tr-xl">
          {badge}
        </span>
      )}
      <h2 className="text-2xl font-bold text-white">{planName}</h2>
      <p className="mt-2 text-3xl font-extrabold text-[#e6ebfc]">{price}</p>
      <p className="mt-6 mb-6 text-lg leading-relaxed text-white/80">
        {beforeCount}
        <strong className="text-2xl font-extrabold text-[#f3aacb]">{highlightedCount}</strong>
        {afterCount}
      </p>
      <ul className="mb-8 space-y-2 text-sm text-white/80">
        {features.map((feature) => (
          <li key={feature} className="flex items-start">
            <span aria-hidden className="mt-1.5 mr-3 h-2 w-2 shrink-0 rounded-full bg-[#f3aacb]" />
            {feature}
          </li>
        ))}
      </ul>
      {action && (
        <button
          type="button"
          className={`mt-auto w-full rounded-full px-6 py-3 text-lg font-bold transition-colors disabled:opacity-60 disabled:cursor-not-allowed ${
            badge ? "bg-[#f3aacb] text-[#334269] hover:bg-[#e6a3c4]" : "bg-[#334269] text-white hover:bg-[#3f5180]"
          }`}
          onClick={action.onClick}
          disabled={action.disabled}
        >
          {action.label}
        </button>
      )}
    </div>
  );
};

export default PricingCard;
