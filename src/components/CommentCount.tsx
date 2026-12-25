import Icon from './Icon.tsx';
import { tn } from '../lib/i18n.ts';

// The number of comments. Nothing for a card without comments.
export default function CommentCount({ comments, className = '' }: { comments: ReadonlyArray<unknown> | undefined; className?: string; }) {
  if (!comments?.length) return null;
  return (
    <span
      data-fidelity="card-comments"
      className={`inline-flex items-center gap-1 tabular-nums ${className}`}
      title={tn('card.commentsTitle', comments.length)}
    >
      <Icon name="message-square" size={11} stroke={2} /> {comments.length}
    </span>
  );
}
