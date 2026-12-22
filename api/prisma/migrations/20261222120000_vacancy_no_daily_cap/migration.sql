-- Stories das vagas sem limite por dia: `daily_cap` nulo = sem limite; com limite, de 1 a 100.
-- Quem estava no teto antigo (20) passa para "sem limite" (pedido do dono, 22/12/2026); os outros valores ficam como estão.
ALTER TABLE "vacancy_story_settings" ALTER COLUMN "daily_cap" DROP NOT NULL;
ALTER TABLE "vacancy_story_settings" DROP CONSTRAINT "vacancy_story_settings_daily_cap_check";
ALTER TABLE "vacancy_story_settings" ADD CONSTRAINT "vacancy_story_settings_daily_cap_check" CHECK (daily_cap BETWEEN 1 AND 100);
UPDATE "vacancy_story_settings" SET "daily_cap" = NULL WHERE "daily_cap" = 20;
