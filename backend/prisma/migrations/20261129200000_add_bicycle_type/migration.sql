-- Bicycles (BR-20, S3-20, #147), part 1 of 2: the vehicle type. PostgreSQL does not
-- let a transaction use an enum value it added ("unsafe use of new value"), and each
-- migration runs in one transaction, so what uses the value goes in part 2.
-- Compatible with the previous version of the API, which runs until the deploy
-- switches versions: no row uses the value yet.

-- AddEnumValue
ALTER TYPE "tipo_vehiculo" ADD VALUE 'BICICLETA';
