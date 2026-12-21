import { formatBytes, type Store } from "@lmsafe/shared";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";

/** Pick a data store; each option shows its free space. */
export function StoreSelect({
  stores,
  value,
  onChange,
  disabled,
  exclude,
  id,
}: {
  stores: Array<Store>;
  value: string | undefined;
  onChange: (id: string) => void;
  disabled?: boolean;
  exclude?: string;
  id?: string;
}) {
  const options = stores.filter((s) => s.id !== exclude);
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger id={id} aria-label="Data store">
        <SelectValue placeholder="Choose a store" />
      </SelectTrigger>
      <SelectContent>
        {options.map((s) => (
          <SelectItem
            key={s.id}
            value={s.id}
            disabled={!s.writable}
            hint={s.freeBytes === null ? "—" : `${formatBytes(s.freeBytes)} free`}
          >
            {s.name}
            {s.isDefault ? " (default)" : ""}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
