import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { TypeOrmCrudService } from '@apso/crud-typeorm';
import { Repository } from 'typeorm';
import { NoteRest } from './NoteRest.entity';

@Injectable()
export class NoteRestService extends TypeOrmCrudService<NoteRest> {
  constructor(@InjectRepository(NoteRest) repo: Repository<NoteRest>) {
    super(repo);
  }
}
