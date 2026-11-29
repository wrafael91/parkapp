-- Bicycles (BR-20, S3-20, #147), part 2 of 2: the code format, the sequence that
-- gives the codes and the legal cap. Compatible with the previous version of the
-- API: it reads the legal cap only for cars and motorcycles, and no stay is a
-- bicycle yet. Rebuilding RI-01 changes an existing table, so an on-demand backup
-- comes first (ADR 0009).

-- RI-01, rebuilt with bicycles: a bicycle has no plate, and its stay keeps the code
-- the system gives it, B and the number with no leading zeros (B1, B23). No car or
-- motorcycle plate starts with one letter and a digit, so the index of RI-02 also
-- keeps one active stay per code. Every CHECK evaluates to true or false, as in S3-03.
ALTER TABLE "estadia" DROP CONSTRAINT "estadia_placa_formato";
ALTER TABLE "estadia" ADD CONSTRAINT "estadia_placa_formato" CHECK (
  ("tipo_vehiculo" = 'CARRO' AND "placa" ~ '^[A-Z]{3}[0-9]{3}$')
  OR ("tipo_vehiculo" = 'MOTO' AND "placa" ~ '^[A-Z]{3}[0-9]{2}[A-Z]$')
  OR ("tipo_vehiculo" = 'BICICLETA' AND "placa" ~ '^B[1-9][0-9]*$')
);

-- RI-22: the number of the code, in order of arrival. It never restarts: a code
-- names one stay in the history and the collection, and a bicycle left overnight
-- keeps its code without clashing with the next day's. As with the receipt number, a
-- failed entry can leave a gap, and no number is given twice.
CREATE SEQUENCE "codigo_bicicleta_seq" AS INTEGER MINVALUE 1 NO CYCLE;

-- Least privilege for parkapp_app (S2-19): USAGE lets it take the next number with
-- nextval; it cannot reset the sequence (setval needs UPDATE, RESTART the owner).
GRANT USAGE ON SEQUENCE "codigo_bicicleta_seq" TO parkapp_app;

-- 2026 legal cap for bicycles (BR-10, BR-15): Decreto 652 de 2025, art. 200, par. 2,
-- as amended by Decreto 026 de 2026, for any parking lot. Same date as the caps of
-- cars and motorcycles: its article 3 makes it effective on its publication in the
-- Registro Distrital (No. 8507, 27 January 2026).
INSERT INTO tope_legal (tipo_vehiculo, valor_minuto, con_sello_oro, norma, vigente_desde)
VALUES (
  'BICICLETA', 10, false,
  'Decreto 652 de 2025, art. 200, par. 2 (modificado por el Decreto 026 de 2026)',
  '2026-01-27 00:00:00-05'
);
