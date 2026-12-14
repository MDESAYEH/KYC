import { MigrationInterface, QueryRunner, Table, TableIndex } from 'typeorm';

/** Messages to OBDX customers / compliance, one row per message (never sent twice). No phone, no text. */
export class ObdxNotification1790000000008 implements MigrationInterface {
  name = 'ObdxNotification1790000000008';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.createTable(
      new Table({
        name: 'obdx_notification',
        columns: [
          { name: 'notification_key', type: 'varchar', length: '120', isPrimary: true },
          { name: 'kind', type: 'varchar', length: '30', isNullable: false },
          { name: 'customer_no', type: 'varchar', length: '40', isNullable: false },
          { name: 'ref', type: 'varchar', length: '80', isNullable: false },
          { name: 'channel', type: 'varchar', length: '20', isNullable: false },
          { name: 'status', type: 'varchar', length: '20', isNullable: false },
          { name: 'attempts', type: 'integer', isNullable: false, default: 0 },
          { name: 'next_at', type: 'datetime', isNullable: true },
          { name: 'last_error', type: 'varchar', length: '200', isNullable: true },
          { name: 'sent_at', type: 'datetime', isNullable: true },
          { name: 'created_at', type: 'datetime', isNullable: false, default: "datetime('now')" },
          { name: 'updated_at', type: 'datetime', isNullable: false, default: "datetime('now')" },
        ],
      }),
    );
    await queryRunner.createIndex(
      'obdx_notification',
      new TableIndex({ name: 'ix_obdx_notification_retry', columnNames: ['status', 'next_at'] }),
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.dropTable('obdx_notification');
  }
}
