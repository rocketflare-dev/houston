-- logs_v1 stream -> logs_v1_sink (Iceberg table houston.logs_v1). Pass-through: rows are flattened and validated in the Worker.
INSERT INTO logs_v1_sink SELECT * FROM logs_v1
