import { useEffect } from 'react';
import type { Place } from '../types';
import AddPlaceForm from './AddPlaceForm';

interface Props {
  editing: Place | null;
  onClose: () => void;
  onSaved: (place: Place) => void;
  onDeleted: (place: Place) => void;
  neighborhoods: string[];
}

export default function PlaceFormModal({ editing, onClose, onSaved, onDeleted, neighborhoods }: Props) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div className="place-modal" role="dialog" aria-modal="true" aria-label={editing ? 'Edit place' : 'Add a place'}>
      <div className="place-modal__backdrop" onClick={onClose} />
      <div className="place-modal__sheet">
        <div className="place-modal__header">
          <span className="filter-sidebar__title">{editing ? 'Edit place' : 'Add a place'}</span>
          <button className="filter-sidebar__close" onClick={onClose} aria-label="Close">
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
              <path d="M4.5 4.5l9 9m0-9l-9 9" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            </svg>
          </button>
        </div>
        <AddPlaceForm editing={editing} onSaved={onSaved} onDeleted={onDeleted} neighborhoods={neighborhoods} />
      </div>
    </div>
  );
}
