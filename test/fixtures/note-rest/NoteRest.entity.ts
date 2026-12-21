import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

/** Test fixture entity for the REST Note module in the shape the CLI generates. */
@Entity('notes')
export class NoteRest {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'text' })
  title: string;
}
