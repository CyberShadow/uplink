ALTER TABLE draft RENAME COLUMN body_html TO body;
ALTER TABLE draft ADD COLUMN format TEXT NOT NULL DEFAULT 'html' CHECK (format IN ('html', 'plain'));
ALTER TABLE draft ADD COLUMN format_revision INTEGER NOT NULL DEFAULT 0;
