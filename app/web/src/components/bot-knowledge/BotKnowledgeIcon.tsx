/** Bot knowledge (M057): an open book with a speech mark. Decorative, like every navigation icon. */
export function BotKnowledgeIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M2 5.5c2.5-1.3 5.5-1.3 8 0v14c-2.5-1.3-5.5-1.3-8 0z" />
      <path d="M10 5.5c1.2-.6 2.5-.9 3.8-1" />
      <path d="M10 19.5c1.2-.6 2.5-.9 3.8-1" />
      <path d="M15 8.5h6.5a.5.5 0 0 1 .5.5v5a.5.5 0 0 1-.5.5H19l-2 2v-2h-2a.5.5 0 0 1-.5-.5V9a.5.5 0 0 1 .5-.5z" />
    </svg>
  );
}
