-- metrics_v1 stream -> metrics_v1_sink (Iceberg table houston.metrics_v1). Pass-through: rows are flattened and validated in the Worker.
INSERT INTO metrics_v1_sink SELECT * FROM metrics_v1
