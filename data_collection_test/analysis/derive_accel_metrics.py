#!/usr/bin/env python3
"""Derive count magnitude and apparent tilt without inventing gyro or sample time."""
import argparse
import csv
import hashlib
import json
import math
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', type=Path, default=Path(__file__).resolve().parents[1] / 'hope-raw-1796086164100.csv')
    parser.add_argument('--output-dir', type=Path, default=Path(__file__).resolve().parent)
    args = parser.parse_args()
    output_csv = args.output_dir / 'hope-accel-derived.csv'
    output_metadata = args.output_dir / 'derived_metrics_metadata.json'
    if args.input.resolve() in (output_csv.resolve(), output_metadata.resolve()):
        raise ValueError('Output must not overwrite the input recording.')
    expected = ['host_received_at_ms', 'host_elapsed_ms', 'packet_index', 'sample_in_packet', 'x_counts', 'y_counts', 'z_counts']
    derived_columns = ['accel_svm_counts', 'apparent_inclination_x_deg', 'apparent_inclination_y_deg', 'apparent_inclination_z_deg']
    rows = []
    with args.input.open(newline='') as handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames != expected:
            raise ValueError('Input must be the original HOPE XYZ CSV schema.')
        for row in reader:
            axes = [int(row[key]) for key in ['x_counts', 'y_counts', 'z_counts']]
            if not all(-32768 <= value <= 32767 for value in axes):
                raise ValueError('Axis value outside signed int16 range.')
            norm = math.sqrt(sum(value * value for value in axes))
            inclinations = [
                math.degrees(math.atan2(axes[index], math.hypot(axes[(index + 1) % 3], axes[(index + 2) % 3])))
                if norm else None for index in range(3)
            ]
            row.update(zip(derived_columns, [norm, *inclinations]))
            rows.append(row)
    args.output_dir.mkdir(parents=True, exist_ok=True)
    with output_csv.open('w', newline='') as handle:
        writer = csv.DictWriter(handle, fieldnames=expected + derived_columns)
        writer.writeheader()
        writer.writerows(rows)
    metadata = {
        'input': args.input.name,
        'input_sha256': hashlib.sha256(args.input.read_bytes()).hexdigest(),
        'output': output_csv.name,
        'output_sha256': hashlib.sha256(output_csv.read_bytes()).hexdigest(),
        'rows': len(rows),
        'magnitude_formula': 'sqrt(x_counts^2 + y_counts^2 + z_counts^2)',
        'inclination_formula': 'degrees(atan2(axis, sqrt(other_axis_1^2 + other_axis_2^2)))',
        'limits': [
            'Magnitude remains in native counts; no g or m/s^2 calibration is applied.',
            'Inclination describes the measured acceleration vector, not verified dynamic device attitude.',
            'Gravity-based tilt interpretation requires quasi-static motion and calibrated axes.',
            'Inclinations are not Euler roll/pitch/yaw, gyroscope angular velocity, or body posture.',
            'No gyro channels, sensor timestamps, sample frequency or interpolated samples are created.',
            'Original source columns and host timing strings are preserved exactly.',
            'A zero-length acceleration vector produces blank inclination fields.',
        ],
    }
    output_metadata.write_text(json.dumps(metadata, indent=2) + '\n')
    print(json.dumps({'rows': len(rows), 'csv': str(output_csv), 'metadata': str(output_metadata)}, indent=2))


if __name__ == '__main__':
    main()
