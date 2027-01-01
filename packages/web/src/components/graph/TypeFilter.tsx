import type { OntologyObjectTypeWire } from '@nexttime/shared';
import { useT } from '../../lib/i18n.js';
import { FilterField, FilterSelect } from '../kit/filter-bar.js';

export interface TypeFilterProps {
  readonly id: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  /** `list_types{kind:'object'}` rows (already filtered / sorted by `objectTypeOptions`);
   *  `undefined` while loading, or when the call failed. */
  readonly types: readonly OntologyObjectTypeWire[] | undefined;
  /** The list could not be read: the control degrades to a text field, so that a type can still be
   *  typed (the kernel's `search{objectType}` takes any string). */
  readonly failed: boolean;
}

/** components/graph/TypeFilter: the ObjectType selector of the search row — every ObjectType of the
 *  workspace's published ontology (`list_types`), or all of them. */
export function TypeFilter({ id, value, onChange, types, failed }: TypeFilterProps) {
  const t = useT();
  const label = t('类型', 'Type');
  if (failed) {
    return (
      <FilterField id={id} label={label}>
        <input
          id={id}
          className="input mono"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={t('全部', 'All')}
          data-testid="graph-type-input"
        />
      </FilterField>
    );
  }
  // A type the list does not hold (a link kept from before, or the list still loading) is still
  // what the results are filtered on, so the control says it.
  const listed = value === '' || (types ?? []).some((type) => type.name === value);
  return (
    <FilterSelect
      id={id}
      label={label}
      value={value}
      onChange={onChange}
      data-testid="graph-type-select"
    >
      <option value="">{t('全部', 'All')}</option>
      {listed ? null : <option value={value}>{value}</option>}
      {(types ?? []).map((type) => (
        <option key={type.name} value={type.name} title={type.description}>
          {type.name}
        </option>
      ))}
    </FilterSelect>
  );
}
